#!/usr/bin/env python3
"""
WireUp ESP32 Wi-Fi bridge worker.

Linux: run inside `unshare --user --map-root-user --net`; slirp4netns creates a
TAP in that namespace and does real host NAT. This worker bridges Ethernet frames
between that TAP and the browser over length-prefixed stdin/stdout frames.

Windows/macOS (userspace mode): no TAP/unshare required. This worker handles
ARP/DHCP/DNS and proxies TCP/UDP to real host sockets, giving the simulated ESP
real outbound network access.

The browser/Vite/Electron side owns the WebSocket and exchanges length-prefixed
Ethernet frames over stdin/stdout. No API response is fabricated.
"""

from __future__ import annotations

import os
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from typing import Dict, Optional, Tuple

TAP_NAME = os.environ.get("ESP_WIFI_BRIDGE_TAP", "tap-wireup")[:15]
NET_CIDR = os.environ.get("ESP_WIFI_BRIDGE_NET", "10.13.37.0/24")
GATEWAY = os.environ.get("ESP_WIFI_BRIDGE_GATEWAY", "10.13.37.2")
DNS = os.environ.get("ESP_WIFI_BRIDGE_DNS", "10.13.37.3")
GUEST = os.environ.get("ESP_WIFI_BRIDGE_GUEST", "10.13.37.15")
NETMASK = os.environ.get("ESP_WIFI_BRIDGE_NETMASK", "255.255.255.0")
GATEWAY_MAC = bytes.fromhex(os.environ.get("ESP_WIFI_BRIDGE_MAC", "02000a0d2502"))
MAX_FRAME = 9216
MODE = (os.environ.get("ESP_WIFI_BRIDGE_MODE") or ("linux" if sys.platform.startswith("linux") else "userspace")).lower()
UPSTREAM_DNS = os.environ.get("ESP_WIFI_BRIDGE_UPSTREAM_DNS", "8.8.8.8")

SOL_PACKET = 263
PACKET_IGNORE_OUTGOING = 23

running = True
guest_socket: socket.socket | None = None
stdout_lock = threading.Lock()


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def emit(frame: bytes) -> None:
    with stdout_lock:
        sys.stdout.buffer.write(struct.pack("!I", len(frame)) + frame)
        sys.stdout.buffer.flush()


def read_exact(count: int) -> bytes | None:
    data = b""
    while len(data) < count:
        chunk = sys.stdin.buffer.read(count - len(data))
        if not chunk:
            return None
        data += chunk
    return data


def checksum(data: bytes) -> int:
    if len(data) % 2:
        data += b"\0"
    total = 0
    for i in range(0, len(data), 2):
        total += (data[i] << 8) + data[i + 1]
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return (~total) & 0xFFFF


def ip_checksum(header: bytes) -> int:
    return checksum(header)


def tcp_checksum(ip_src: bytes, ip_dst: bytes, tcp_segment: bytes) -> int:
    pseudo = struct.pack("!4s4sBBH", ip_src, ip_dst, 0, 6, len(tcp_segment))
    return checksum(pseudo + tcp_segment)


def udp_checksum(ip_src: bytes, ip_dst: bytes, udp_segment: bytes) -> int:
    pseudo = struct.pack("!4s4sBBH", ip_src, ip_dst, 0, 17, len(udp_segment))
    s = checksum(pseudo + udp_segment)
    return s if s != 0 else 0xFFFF


def ipv4_packet(source: str, destination: str, payload: bytes, protocol: int, ident: int = 0, ttl: int = 64) -> bytes:
    header = struct.pack(
        "!BBHHHBBH4s4s",
        0x45, 0, 20 + len(payload), ident & 0xFFFF, 0, ttl, protocol, 0,
        socket.inet_aton(source), socket.inet_aton(destination),
    )
    value = ip_checksum(header)
    return header[:10] + struct.pack("!H", value) + header[12:] + payload


def udp_packet(source_port: int, destination_port: int, payload: bytes, src_ip: str, dst_ip: str) -> bytes:
    udp = struct.pack("!HHHH", source_port, destination_port, 8 + len(payload), 0) + payload
    csum = udp_checksum(socket.inet_aton(src_ip), socket.inet_aton(dst_ip), udp)
    return struct.pack("!HHHH", source_port, destination_port, 8 + len(payload), csum) + payload


def ethernet(dst_mac: bytes, src_mac: bytes, ethertype: int, payload: bytes) -> bytes:
    return dst_mac + src_mac + struct.pack("!H", ethertype) + payload


def mac_str(mac: bytes) -> str:
    return ":".join(f"{b:02x}" for b in mac)


def dhcp_message_type(frame: bytes) -> int:
    """Return DHCP message type (1=discover,3=request,...) or 0 if not DHCP."""
    if len(frame) < 14 + 20 + 8 + 244 or frame[12:14] != b"\x08\x00":
        return 0
    ip = frame[14:]
    ver_ihl = ip[0]
    if (ver_ihl >> 4) != 4:
        return 0
    ihl = (ver_ihl & 0x0F) * 4
    if len(ip) < ihl + 8 + 244 or ip[9] != 17:
        return 0
    udp = ip[ihl:]
    src_port, dst_port = struct.unpack("!HH", udp[:4])
    if dst_port != 67:
        return 0
    dhcp = udp[8:]
    if dhcp[236:240] != bytes.fromhex("63825363"):
        return 0
    offset = 240
    while offset + 2 <= len(dhcp):
        code = dhcp[offset]
        if code == 255:
            break
        if code == 0:
            offset += 1
            continue
        length = dhcp[offset + 1]
        offset += 2
        if code == 53 and length >= 1 and offset + length <= len(dhcp):
            return dhcp[offset]
        offset += length
    return 0


def dhcp_reply(request: bytes, message_type: int) -> Optional[bytes]:
    if len(request) < 14 + 20 + 8 + 236 or request[12:14] != b"\x08\x00":
        return None
    ip = request[14:]
    ihl = (ip[0] & 0x0F) * 4
    if (ip[0] >> 4) != 4 or ihl < 20 or ip[9] != 17:
        return None
    udp_offset = ihl
    if len(ip) < udp_offset + 8:
        return None
    destination_port = struct.unpack("!H", ip[udp_offset + 2:udp_offset + 4])[0]
    if destination_port != 67:
        return None
    dhcp = ip[udp_offset + 8:]
    if len(dhcp) < 240 or dhcp[0] != 1 or dhcp[236:240] != bytes.fromhex("63825363"):
        return None

    bootp = bytearray(236)
    bootp[0:4] = bytes([2, 1, 6, 0])
    bootp[4:8] = dhcp[4:8]
    bootp[8:10] = dhcp[8:10]
    bootp[12:16] = dhcp[12:16]
    bootp[16:20] = socket.inet_aton(GUEST)
    bootp[20:24] = socket.inet_aton(GATEWAY)
    bootp[28:44] = dhcp[28:44]

    options = bytearray()
    options += bytes([53, 1, message_type])
    options += bytes([54, 4]) + socket.inet_aton(GATEWAY)
    options += bytes([1, 4]) + socket.inet_aton(NETMASK)
    options += bytes([3, 4]) + socket.inet_aton(GATEWAY)
    options += bytes([6, 4]) + socket.inet_aton(DNS)
    options += bytes([51, 4]) + struct.pack("!I", 3600)
    options += bytes([58, 4]) + struct.pack("!I", 1800)
    options += bytes([59, 4]) + struct.pack("!I", 3150)
    options.append(255)

    bootp[236:240] = bytes.fromhex("63825363")
    packet = bytes(bootp) + bytes(options)
    udp = udp_packet(67, 68, packet, GATEWAY, "255.255.255.255")
    ip_packet = ipv4_packet(GATEWAY, "255.255.255.255", udp, 17)
    return ethernet(b"\xff" * 6, GATEWAY_MAC, 0x0800, ip_packet)


def parse_ipv4(frame: bytes):
    if len(frame) < 34 or frame[12:14] != b"\x08\x00":
        return None
    ip = frame[14:]
    ver_ihl = ip[0]
    if (ver_ihl >> 4) != 4:
        return None
    ihl = (ver_ihl & 0x0F) * 4
    if len(ip) < ihl:
        return None
    total_len = struct.unpack("!H", ip[2:4])[0]
    proto = ip[9]
    src = socket.inet_ntoa(ip[12:16])
    dst = socket.inet_ntoa(ip[16:20])
    payload = ip[ihl:total_len] if total_len >= ihl else ip[ihl:]
    return {
        "eth_dst": frame[0:6], "eth_src": frame[6:12], "ip": ip, "ihl": ihl,
        "proto": proto, "src": src, "dst": dst, "payload": payload, "ident": struct.unpack("!H", ip[4:6])[0],
    }


class UserspaceBridge:
    def __init__(self) -> None:
        self.guest_mac = b"\xff\xff\xff\xff\xff\xff"
        self.lock = threading.Lock()
        self.tcp: Dict[Tuple[str, int, str, int], dict] = {}
        self.udp: Dict[Tuple[str, int, str, int], dict] = {}
        self.ident = 1000

    def _next_ident(self) -> int:
        self.ident = (self.ident + 1) & 0xFFFF
        return self.ident

    def handle_frame(self, frame: bytes) -> None:
        if len(frame) < 14:
            return
        dst = frame[0:6]
        src = frame[6:12]
        ethertype = struct.unpack("!H", frame[12:14])[0]
        self.guest_mac = src

        if ethertype == 0x0806:  # ARP
            self._handle_arp(frame)
            return
        if ethertype != 0x0800:
            return

        msg_type = dhcp_message_type(frame)
        if msg_type in (1, 3):
            reply = dhcp_reply(frame, 2 if msg_type == 1 else 5)
            if reply:
                emit(reply)
            return

        pkt = parse_ipv4(frame)
        if not pkt:
            return
        if pkt["proto"] == 1:
            self._handle_icmp(pkt)
        elif pkt["proto"] == 17:
            self._handle_udp(pkt)
        elif pkt["proto"] == 6:
            self._handle_tcp(pkt)

    def _send_ip(self, dst_mac: bytes, src_ip: str, dst_ip: str, proto: int, payload: bytes) -> None:
        ip = ipv4_packet(src_ip, dst_ip, payload, proto, ident=self._next_ident())
        emit(ethernet(dst_mac, GATEWAY_MAC, 0x0800, ip))

    def _handle_arp(self, frame: bytes) -> None:
        if len(frame) < 42:
            return
        arp = frame[14:42]
        htype, ptype, hlen, plen, oper = struct.unpack("!HHBBH", arp[:8])
        if htype != 1 or ptype != 0x0800 or hlen != 6 or plen != 4 or oper != 1:
            return
        sha = arp[8:14]
        spa = arp[14:18]
        tpa = arp[24:28]
        target_ip = socket.inet_ntoa(tpa)
        # Reply for gateway and DNS virtual IPs.
        if target_ip not in (GATEWAY, DNS):
            return
        reply = struct.pack("!HHBBH", 1, 0x0800, 6, 4, 2)
        reply += GATEWAY_MAC + tpa + sha + spa
        # pad to min ethernet payload
        if len(reply) < 28:
            reply += b"\x00" * (28 - len(reply))
        emit(ethernet(sha, GATEWAY_MAC, 0x0806, reply))

    def _handle_icmp(self, pkt: dict) -> None:
        payload = pkt["payload"]
        if len(payload) < 8:
            return
        icmp_type, code = payload[0], payload[1]
        if icmp_type != 8:  # echo request
            return
        # Echo reply
        data = bytearray(payload)
        data[0] = 0
        data[2] = 0
        data[3] = 0
        csum = checksum(bytes(data))
        data[2] = (csum >> 8) & 0xFF
        data[3] = csum & 0xFF
        self._send_ip(pkt["eth_src"], pkt["dst"], pkt["src"], 1, bytes(data))

    def _handle_udp(self, pkt: dict) -> None:
        payload = pkt["payload"]
        if len(payload) < 8:
            return
        src_port, dst_port, length, _ = struct.unpack("!HHHH", payload[:8])
        data = payload[8:length] if length >= 8 else payload[8:]
        key = (pkt["src"], src_port, pkt["dst"], dst_port)
        with self.lock:
            flow = self.udp.get(key)
        if flow is None:
            flow = self._new_udp_flow(pkt["src"], src_port, pkt["dst"], dst_port, pkt["eth_src"])
        if not flow:
            return
        try:
            # Forward to real destination. If destination is our virtual DNS/gateway, use upstream DNS.
            target_ip = pkt["dst"]
            target_port = dst_port
            if dst_port == 53 and target_ip in (GATEWAY, DNS):
                target_ip = UPSTREAM_DNS
            flow["sock"].sendto(data, (target_ip, target_port))
        except OSError as e:
            log(f"UDP send error {key}: {e}")

    def _new_udp_flow(self, src_ip: str, src_port: int, dst_ip: str, dst_port: int, guest_mac: bytes):
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(30)
        except OSError:
            return None
        flow = {
            "sock": sock, "src_ip": src_ip, "src_port": src_port,
            "dst_ip": dst_ip, "dst_port": dst_port, "guest_mac": guest_mac,
            "last": time.time(),
        }
        key = (src_ip, src_port, dst_ip, dst_port)
        with self.lock:
            self.udp[key] = flow
        t = threading.Thread(target=self._udp_recv_loop, args=(key,), daemon=True)
        t.start()
        return flow

    def _udp_recv_loop(self, key: Tuple[str, int, str, int]) -> None:
        with self.lock:
            flow = self.udp.get(key)
        if not flow:
            return
        sock = flow["sock"]
        try:
            while running:
                try:
                    data, addr = sock.recvfrom(65535)
                except socket.timeout:
                    # expire idle flow
                    if time.time() - flow["last"] > 60:
                        break
                    continue
                except OSError:
                    break
                flow["last"] = time.time()
                src_ip = flow["dst_ip"]
                src_port = flow["dst_port"]
                # If we forwarded to upstream DNS, present as coming from virtual DNS/gateway.
                if flow["dst_port"] == 53 and flow["dst_ip"] in (GATEWAY, DNS):
                    src_ip = flow["dst_ip"]
                udp = udp_packet(src_port, flow["src_port"], data, src_ip, flow["src_ip"])
                self._send_ip(flow["guest_mac"], src_ip, flow["src_ip"], 17, udp)
        finally:
            try:
                sock.close()
            except OSError:
                pass
            with self.lock:
                self.udp.pop(key, None)

    def _tcp_send(self, flow: dict, flags: int, payload: bytes = b"", seq: Optional[int] = None, ack: Optional[int] = None) -> None:
        if seq is None:
            seq = flow["our_seq"]
        if ack is None:
            ack = flow["guest_seq"]
        src_ip = flow["dst_ip"]
        dst_ip = flow["src_ip"]
        src_port = flow["dst_port"]
        dst_port = flow["src_port"]
        data_offset = 5 << 4
        window = 65535
        tcp_hdr = struct.pack("!HHIIBBHHH", src_port, dst_port, seq & 0xFFFFFFFF, ack & 0xFFFFFFFF, data_offset, flags, window, 0, 0)
        csum = tcp_checksum(socket.inet_aton(src_ip), socket.inet_aton(dst_ip), tcp_hdr + payload)
        tcp_hdr = struct.pack("!HHIIBBHHH", src_port, dst_port, seq & 0xFFFFFFFF, ack & 0xFFFFFFFF, data_offset, flags, window, csum, 0)
        self._send_ip(flow["guest_mac"], src_ip, dst_ip, 6, tcp_hdr + payload)

    def _handle_tcp(self, pkt: dict) -> None:
        payload = pkt["payload"]
        if len(payload) < 20:
            return
        src_port, dst_port, seq, ack, offset_flags = struct.unpack("!HHIIB", payload[:13])
        data_offset = ((offset_flags >> 4) & 0xF) * 4
        if len(payload) < data_offset:
            return
        flags = payload[13]
        # window = struct.unpack("!H", payload[14:16])[0]
        data = payload[data_offset:]
        key = (pkt["src"], src_port, pkt["dst"], dst_port)
        with self.lock:
            flow = self.tcp.get(key)

        syn = bool(flags & 0x02)
        fin = bool(flags & 0x01)
        rst = bool(flags & 0x04)
        ack_flag = bool(flags & 0x10)

        if rst:
            if flow:
                self._close_tcp_flow(key, flow)
            return

        if syn and not ack_flag:
            # New connection
            if flow:
                self._close_tcp_flow(key, flow)
            flow = {
                "src_ip": pkt["src"], "src_port": src_port,
                "dst_ip": pkt["dst"], "dst_port": dst_port,
                "guest_mac": pkt["eth_src"],
                "guest_seq": (seq + 1) & 0xFFFFFFFF,
                "our_seq": 1000,
                "state": "SYN_RECEIVED",
                "sock": None,
                "connected": False,
                "last": time.time(),
            }
            # Open real socket to destination
            try:
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.setblocking(False)
                err = s.connect_ex((pkt["dst"], dst_port))
                flow["sock"] = s
                flow["connect_err"] = err
                # connect_ex returns 0 if connected immediately, or EINPROGRESS/WSAEWOULDBLOCK
                if err in (0,):
                    flow["connected"] = True
            except OSError as e:
                log(f"TCP connect failed {key}: {e}")
                # send RST
                flow["our_seq"] = 0
                flow["guest_seq"] = (seq + 1) & 0xFFFFFFFF
                self._tcp_send(flow, 0x14)  # RST+ACK
                return
            with self.lock:
                self.tcp[key] = flow
            # Reply SYN-ACK
            self._tcp_send(flow, 0x12)  # SYN+ACK
            flow["our_seq"] = (flow["our_seq"] + 1) & 0xFFFFFFFF
            # Start watcher thread
            threading.Thread(target=self._tcp_watch, args=(key,), daemon=True).start()
            return

        if not flow:
            # Unknown flow; RST
            fake = {
                "src_ip": pkt["src"], "src_port": src_port,
                "dst_ip": pkt["dst"], "dst_port": dst_port,
                "guest_mac": pkt["eth_src"],
                "our_seq": ack if ack_flag else 0,
                "guest_seq": (seq + len(data) + (1 if fin else 0) + (1 if syn else 0)) & 0xFFFFFFFF,
            }
            if ack_flag:
                self._tcp_send(fake, 0x04)  # RST
            return

        flow["last"] = time.time()

        if flow["state"] == "SYN_RECEIVED" and ack_flag:
            flow["state"] = "ESTABLISHED"
            flow["connected"] = True

        if data:
            if flow.get("sock") and flow["state"] in ("ESTABLISHED", "SYN_RECEIVED", "FIN_WAIT_GUEST"):
                try:
                    # Non-blocking sockets may need buffering; try a simple send loop.
                    total_sent = 0
                    view = memoryview(data)
                    while total_sent < len(view):
                        try:
                            n = flow["sock"].send(view[total_sent:])
                            if n <= 0:
                                raise OSError("socket closed")
                            total_sent += n
                        except BlockingIOError:
                            time.sleep(0.01)
                        except OSError:
                            self._tcp_send(flow, 0x14)
                            self._close_tcp_flow(key, flow)
                            return
                except OSError:
                    self._tcp_send(flow, 0x14)
                    self._close_tcp_flow(key, flow)
                    return
            flow["guest_seq"] = (seq + len(data)) & 0xFFFFFFFF
            # ACK data
            self._tcp_send(flow, 0x10)
        elif fin:
            flow["guest_seq"] = (seq + 1) & 0xFFFFFFFF
            # ACK FIN and send our FIN
            self._tcp_send(flow, 0x10)
            self._tcp_send(flow, 0x11)  # FIN+ACK
            flow["our_seq"] = (flow["our_seq"] + 1) & 0xFFFFFFFF
            flow["state"] = "CLOSED"
            self._close_tcp_flow(key, flow)
        elif ack_flag and not data:
            # pure ACK (handshake completion or ack of our data)
            pass

    def _tcp_watch(self, key: Tuple[str, int, str, int]) -> None:
        with self.lock:
            flow = self.tcp.get(key)
        if not flow:
            return
        sock = flow["sock"]
        if not sock:
            return
        # wait for connect
        deadline = time.time() + 10
        while running and time.time() < deadline:
            with self.lock:
                f = self.tcp.get(key)
            if not f:
                return
            if f["state"] == "CLOSED":
                return
            try:
                err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            except OSError:
                err = 1
            if err == 0 and f.get("connected"):
                break
            # if nonblocking connect finished with error
            if err != 0 and f.get("connect_err") not in (0, 115, 10035, 36):  # EINPROGRESS variants
                pass
            # check writability to detect connect completion
            try:
                _, writable, _ = select.select([], [sock], [], 0.2)
            except OSError:
                writable = []
            if writable:
                try:
                    err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                except OSError:
                    err = 1
                if err == 0:
                    f["connected"] = True
                    break
                else:
                    # connection failed
                    try:
                        self._tcp_send(f, 0x14)  # RST+ACK
                    except Exception:
                        pass
                    self._close_tcp_flow(key, f)
                    return
            if time.time() - f["last"] > 15:
                self._close_tcp_flow(key, f)
                return
        else:
            self._close_tcp_flow(key, flow)
            return

        # connected: relay data from host to guest
        try:
            sock.setblocking(False)
        except OSError:
            pass
        while running:
            with self.lock:
                f = self.tcp.get(key)
            if not f or f["state"] == "CLOSED":
                return
            try:
                readable, _, _ = select.select([sock], [], [], 0.5)
            except OSError:
                break
            if not readable:
                if time.time() - f["last"] > 120:
                    break
                continue
            try:
                data = sock.recv(4096)
            except BlockingIOError:
                continue
            except OSError:
                break
            if not data:
                # remote closed
                try:
                    self._tcp_send(f, 0x11)  # FIN+ACK
                    f["our_seq"] = (f["our_seq"] + 1) & 0xFFFFFFFF
                except Exception:
                    pass
                break
            # send in chunks
            off = 0
            while off < len(data):
                chunk = data[off:off+1460]
                off += len(chunk)
                try:
                    self._tcp_send(f, 0x18, chunk)  # PSH+ACK
                except Exception:
                    self._close_tcp_flow(key, f)
                    return
                f["our_seq"] = (f["our_seq"] + len(chunk)) & 0xFFFFFFFF
                f["last"] = time.time()
        self._close_tcp_flow(key, flow if flow else {"sock": sock})

    def _close_tcp_flow(self, key, flow: dict) -> None:
        sock = flow.get("sock")
        if sock:
            try:
                sock.close()
            except OSError:
                pass
        with self.lock:
            self.tcp.pop(key, None)


# ---------------- Linux TAP/slirp4netns mode ----------------

def open_guest_socket(timeout_seconds: float = 12.0) -> socket.socket:
    """Bind to the TAP that slirp4netns creates in this network namespace."""
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        found = subprocess.run(
            ["ip", "link", "show", TAP_NAME], capture_output=True, text=True
        )
        if found.returncode == 0:
            break
        time.sleep(0.1)
    else:
        raise RuntimeError(f"Timed out waiting for slirp4netns TAP {TAP_NAME}")

    for args in (
        ["ip", "link", "set", "dev", TAP_NAME, "up"],
        ["ip", "link", "set", "dev", TAP_NAME, "promisc", "on"],
    ):
        result = subprocess.run(args, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"Could not configure {TAP_NAME}: {result.stderr.strip()}")

    packet = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(socket.ETH_P_ALL))
    try:
        packet.setsockopt(SOL_PACKET, PACKET_IGNORE_OUTGOING, 1)
        packet.bind((TAP_NAME, 0, socket.htons(socket.ETH_P_ALL)))
    except Exception:
        packet.close()
        raise
    log(f"BRIDGE_READY tap={TAP_NAME} cidr={NET_CIDR} guest={GUEST}")
    return packet


def host_reader(packet: socket.socket) -> None:
    """Deliver frames from slirp4netns back to the guest emulator."""
    while running:
        try:
            readable, _, _ = select.select([packet], [], [], 0.5)
        except (OSError, ValueError):
            break
        if not readable:
            continue
        try:
            frame, _ = packet.recvfrom(65535)
        except OSError:
            break
        if frame:
            emit(frame)


def run_linux_tap_mode() -> int:
    global running, guest_socket
    guest_socket = open_guest_socket()
    threading.Thread(target=host_reader, args=(guest_socket,), daemon=True).start()
    while running:
        header = read_exact(4)
        if header is None:
            break
        length = struct.unpack("!I", header)[0]
        if length < 14 or length > MAX_FRAME:
            raise RuntimeError(f"Invalid Ethernet frame length {length}")
        frame = read_exact(length)
        if frame is None:
            break
        msg_type = dhcp_message_type(frame)
        if msg_type in (1, 3):
            reply = dhcp_reply(frame, 2 if msg_type == 1 else 5)
            if reply:
                emit(reply)
            continue
        guest_socket.send(frame)
    return 0


def run_userspace_mode() -> int:
    global running
    bridge = UserspaceBridge()
    log(f"BRIDGE_READY mode=userspace cidr={NET_CIDR} guest={GUEST} dns={UPSTREAM_DNS}")
    while running:
        header = read_exact(4)
        if header is None:
            break
        length = struct.unpack("!I", header)[0]
        if length < 14 or length > MAX_FRAME:
            raise RuntimeError(f"Invalid Ethernet frame length {length}")
        frame = read_exact(length)
        if frame is None:
            break
        try:
            bridge.handle_frame(frame)
        except Exception as e:
            log(f"USERSpace frame error: {e}")
    return 0


def main() -> int:
    global running, guest_socket
    def _stop(*_):
        global running
        running = False
    signal.signal(signal.SIGINT, _stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _stop)
    try:
        mode = MODE
        if mode == "linux":
            return run_linux_tap_mode()
        return run_userspace_mode()
    except Exception as error:
        log(f"BRIDGE_ERROR {error}")
        return 1
    finally:
        running = False
        if guest_socket is not None:
            try:
                guest_socket.close()
            except OSError:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
