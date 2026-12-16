package com.wireup.android;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import android.util.Log;

import org.apache.commons.compress.archivers.tar.TarArchiveEntry;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import org.tukaani.xz.XZInputStream;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * The app's built-in Linux environment, the same idea as Termux's
 * proot-distro: an Ubuntu rootfs unpacked into the app's private storage and
 * run through proot, so opencode, Python, Node and arduino-cli get an ordinary
 * glibc Linux. The rootfs is replaced on app updates; /root is a separate
 * folder (home/) that survives them and holds projects, the database, logins
 * and Arduino cores.
 */
public final class LinuxRuntime {
    public enum State { IDLE, INSTALLING, STARTING, RUNNING, FAILED }

    public static final int UI_PORT = 5280;
    public static final String UI_ORIGIN = "http://127.0.0.1:" + UI_PORT;
    private static final String TAG = "WireUpRuntime";
    private static final String ASSET_DIR = "wireup-runtime";

    private static LinuxRuntime instance;

    private final Context context;
    private final File base;
    private final File rootfs;
    private final File home;
    private final File tmp;
    private final File fakeProc;
    private final File logFile;

    private volatile State state = State.IDLE;
    private volatile String message = "";
    private volatile int progress = -1;
    private volatile String lastHealth = "";
    private Process process;
    private Thread worker;

    public static synchronized LinuxRuntime get(Context context) {
        if (instance == null) instance = new LinuxRuntime(context.getApplicationContext());
        return instance;
    }

    private LinuxRuntime(Context context) {
        this.context = context;
        base = new File(context.getFilesDir(), "linux");
        rootfs = new File(base, "rootfs");
        home = new File(base, "home");
        tmp = new File(base, "tmp");
        fakeProc = new File(base, "fakeproc");
        logFile = new File(base, "runtime.log");
    }

    public State state() { return state; }
    public String message() { return message; }
    public int progress() { return progress; }
    public String lastHealth() { return lastHealth; }
    public File logFile() { return logFile; }
    public File homeDir() { return home; }

    /** Install (if needed) and start the environment on a background thread. */
    public synchronized void startAsync() {
        if (worker != null && worker.isAlive()) return;
        if (state == State.RUNNING && isProcessAlive()) return;
        worker = new Thread(this::run, "wireup-runtime");
        worker.start();
    }

    public synchronized void restartAsync() {
        stop();
        state = State.IDLE;
        startAsync();
    }

    private void run() {
        try {
            base.mkdirs();
            home.mkdirs();
            tmp.mkdirs();
            install();
            launch();
            waitUntilReady();
        } catch (Throwable error) {
            Log.e(TAG, "runtime failed", error);
            appendLog("[android] runtime failed: " + error);
            message = String.valueOf(error.getMessage() != null ? error.getMessage() : error);
            state = State.FAILED;
        }
    }

    // ── Install ──────────────────────────────────────────────────────────

    private String bundledVersion() throws IOException {
        try (InputStream in = context.getAssets().open(ASSET_DIR + "/version.txt")) {
            return readAll(in).trim();
        }
    }

    private void install() throws IOException, ErrnoException {
        String version;
        try {
            version = bundledVersion();
        } catch (IOException missing) {
            throw new IOException("This APK has no Linux environment bundled (assets/" + ASSET_DIR + " is missing).");
        }
        File marker = new File(rootfs, ".wireup-version");
        if (marker.isFile() && version.equals(readFile(marker).trim())) {
            writeRuntimeFiles();
            return;
        }

        state = State.INSTALLING;
        message = "Unpacking the Linux environment (first start takes a few minutes)…";
        progress = 0;
        appendLog("[android] installing Linux environment " + version);

        File staging = new File(base, "rootfs.new");
        deleteTree(staging);
        staging.mkdirs();

        long total = -1;
        try (AssetFileDescriptor fd = context.getAssets().openFd(ASSET_DIR + "/rootfs.tar.xz")) {
            total = fd.getLength();
        } catch (IOException compressedAsset) {
            // Asset was stored compressed; progress falls back to file count.
        }
        final long totalBytes = total;
        long[] read = {0};
        InputStream raw = new BufferedInputStream(context.getAssets().open(ASSET_DIR + "/rootfs.tar.xz"), 1 << 16);
        InputStream counting = new FilterInputStream(raw) {
            @Override public int read() throws IOException {
                int b = super.read();
                if (b >= 0) tick(1);
                return b;
            }
            @Override public int read(byte[] buf, int off, int len) throws IOException {
                int n = super.read(buf, off, len);
                if (n > 0) tick(n);
                return n;
            }
            private void tick(long n) {
                read[0] += n;
                if (totalBytes > 0) progress = (int) Math.min(99, read[0] * 100 / totalBytes);
            }
        };

        List<String[]> hardLinks = new ArrayList<>();
        int files = 0;
        try (TarArchiveInputStream tar = new TarArchiveInputStream(new XZInputStream(counting, 256 * 1024))) {
            TarArchiveEntry entry;
            byte[] buffer = new byte[1 << 16];
            while ((entry = tar.getNextEntry()) != null) {
                String name = entry.getName();
                while (name.startsWith("./")) name = name.substring(2);
                while (name.startsWith("/")) name = name.substring(1);
                if (name.isEmpty() || name.equals(".")) continue;
                if (name.contains("../") || name.equals("..")) continue;
                File out = new File(staging, name);
                int mode = entry.getMode() & 07777;
                if (entry.isDirectory()) {
                    out.mkdirs();
                    chmod(out, (mode | 0700) & 07777);
                } else if (entry.isSymbolicLink()) {
                    ensureParent(out);
                    deleteQuietly(out);
                    Os.symlink(entry.getLinkName(), out.getAbsolutePath());
                } else if (entry.isLink()) {
                    String target = entry.getLinkName();
                    while (target.startsWith("./")) target = target.substring(2);
                    while (target.startsWith("/")) target = target.substring(1);
                    hardLinks.add(new String[]{target, name});
                } else if (entry.isFile()) {
                    ensureParent(out);
                    deleteQuietly(out);
                    try (OutputStream os = new FileOutputStream(out)) {
                        int n;
                        while ((n = tar.read(buffer)) > 0) os.write(buffer, 0, n);
                    }
                    chmod(out, (mode | 0600) & 07777);
                }
                // Device nodes, FIFOs etc. are skipped: proot binds the real /dev.
                if (++files % 2000 == 0) {
                    message = "Unpacking the Linux environment… " + files + " files";
                }
            }
        }
        for (String[] link : hardLinks) {
            File target = new File(staging, link[0]);
            File out = new File(staging, link[1]);
            ensureParent(out);
            deleteQuietly(out);
            try {
                Os.link(target.getAbsolutePath(), out.getAbsolutePath());
            } catch (ErrnoException notAllowed) {
                copyFile(target, out);
            }
        }

        progress = 100;
        message = "Finishing setup…";
        writeFile(new File(staging, ".wireup-version"), version + "\n");
        File old = new File(base, "rootfs.old");
        deleteTree(old);
        if (rootfs.exists() && !rootfs.renameTo(old)) deleteTree(rootfs);
        if (!staging.renameTo(rootfs)) throw new IOException("Could not activate the new Linux environment.");
        deleteTree(old);
        writeRuntimeFiles();
        appendLog("[android] installed " + files + " entries");
    }

    /** Files proot needs that the image cannot know: DNS, hosts, fake /proc. */
    private void writeRuntimeFiles() throws IOException {
        File etc = new File(rootfs, "etc");
        etc.mkdirs();
        File resolv = new File(etc, "resolv.conf");
        deleteQuietly(resolv);
        File resolvTemplate = new File(etc, "resolv.conf.wireup");
        writeFile(resolv, resolvTemplate.isFile() ? readFile(resolvTemplate) : "nameserver 8.8.8.8\nnameserver 1.1.1.1\n");
        File hosts = new File(etc, "hosts");
        deleteQuietly(hosts);
        writeFile(hosts, "127.0.0.1 localhost localhost.localdomain\n::1 localhost ip6-localhost ip6-loopback\n");
        File hostname = new File(etc, "hostname");
        deleteQuietly(hostname);
        writeFile(hostname, "wireup\n");
        new File(rootfs, "tmp").mkdirs();
        chmodQuietly(new File(rootfs, "tmp"), 01777);

        fakeProc.mkdirs();
        writeFile(new File(fakeProc, "loadavg"), "0.12 0.07 0.02 2/165 765\n");
        writeFile(new File(fakeProc, "uptime"), "7000.00 30000.00\n");
        writeFile(new File(fakeProc, "version"),
                "Linux version 6.2.1-WireUp (wireup@android) (gcc version 12.2.0) #1 SMP PREEMPT_DYNAMIC Fri Mar 10 00:00:00 UTC 2023\n");
        StringBuilder stat = new StringBuilder();
        int cpus = Runtime.getRuntime().availableProcessors();
        stat.append("cpu  1957 0 2877 93280 262 342 254 87 0 0\n");
        for (int i = 0; i < cpus; i++) stat.append("cpu").append(i).append(" 245 0 360 11660 33 43 32 11 0 0\n");
        stat.append("intr 63361 0 9 0 0 0 0 0 0 0 0 0 0 0 0 0 0\nctxt 38014093\nbtime 1694292441\n")
            .append("processes 26442\nprocs_running 1\nprocs_blocked 0\nsoftirq 75663 0 5903 6 25375 10774 0 243 11685 0 21677\n");
        writeFile(new File(fakeProc, "stat"), stat.toString());
        writeFile(new File(fakeProc, "vmstat"),
                "nr_free_pages 1743136\nnr_zone_inactive_anon 179281\nnr_zone_active_anon 7183\n"
                + "nr_zone_inactive_file 22858\nnr_zone_active_file 51328\nnr_mlock 0\npgpgin 198\npgpgout 0\n"
                + "pswpin 0\npswpout 0\npgfault 37291463\npgmajfault 6854\n");
        writeFile(new File(fakeProc, "cap_last_cap"), "40\n");
        writeFile(new File(fakeProc, "max_user_watches"), "8192\n");
    }

    // ── Launch ───────────────────────────────────────────────────────────

    /** The proot command line that enters the environment, like proot-distro login. */
    public List<String> prootCommand(List<String> command) {
        String nativeDir = context.getApplicationInfo().nativeLibraryDir;
        List<String> args = new ArrayList<>();
        args.add(nativeDir + "/libproot.so");
        args.add("--kill-on-exit");
        args.add("--link2symlink");
        args.add("-0");
        args.add("-L");
        args.add("--sysvipc");
        args.add("--kernel-release=6.2.1-WireUp");
        args.add("-r");
        args.add(rootfs.getAbsolutePath());
        bind(args, "/dev", null);
        bind(args, "/proc", null);
        bind(args, "/sys", null);
        bind(args, "/dev/urandom", "/dev/random");
        bind(args, "/proc/self/fd", "/dev/fd");
        bind(args, "/proc/self/fd/0", "/dev/stdin");
        bind(args, "/proc/self/fd/1", "/dev/stdout");
        bind(args, "/proc/self/fd/2", "/dev/stderr");
        bind(args, tmp.getAbsolutePath(), "/dev/shm");
        bind(args, home.getAbsolutePath(), "/root");
        // Android hides some /proc files from apps; programs that read them
        // (node, python, top) get harmless stand-ins instead.
        fakeIfUnreadable(args, "/proc/loadavg", "loadavg");
        fakeIfUnreadable(args, "/proc/stat", "stat");
        fakeIfUnreadable(args, "/proc/uptime", "uptime");
        fakeIfUnreadable(args, "/proc/version", "version");
        fakeIfUnreadable(args, "/proc/vmstat", "vmstat");
        fakeIfUnreadable(args, "/proc/sys/kernel/cap_last_cap", "cap_last_cap");
        fakeIfUnreadable(args, "/proc/sys/fs/inotify/max_user_watches", "max_user_watches");
        args.add("-w");
        args.add("/root");
        args.add("/usr/bin/env");
        args.add("-i");
        args.add("HOME=/root");
        args.add("USER=root");
        args.add("LOGNAME=root");
        args.add("SHELL=/bin/bash");
        args.add("TERM=xterm-256color");
        args.add("COLORTERM=truecolor");
        args.add("LANG=C.UTF-8");
        args.add("TMPDIR=/tmp");
        args.add("PATH=/opt/wireup/bin:/opt/wireup/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
        args.addAll(command);
        return args;
    }

    private void bind(List<String> args, String source, String target) {
        args.add("-b");
        args.add(target == null ? source : source + ":" + target);
    }

    private void fakeIfUnreadable(List<String> args, String path, String fake) {
        if (canRead(path)) return;
        bind(args, new File(fakeProc, fake).getAbsolutePath(), path);
    }

    private static boolean canRead(String path) {
        try (FileInputStream in = new FileInputStream(path)) {
            return in.read() >= 0;
        } catch (IOException | SecurityException e) {
            return false;
        }
    }

    public ProcessBuilder processBuilder(List<String> command) {
        ProcessBuilder pb = new ProcessBuilder(prootCommand(command));
        String nativeDir = context.getApplicationInfo().nativeLibraryDir;
        pb.environment().put("PROOT_LOADER", nativeDir + "/libproot-loader.so");
        File loader32 = new File(nativeDir, "libproot-loader32.so");
        if (loader32.exists()) pb.environment().put("PROOT_LOADER_32", loader32.getAbsolutePath());
        pb.environment().put("PROOT_TMP_DIR", tmp.getAbsolutePath());
        pb.environment().put("LD_LIBRARY_PATH", nativeDir);
        pb.directory(base);
        return pb;
    }

    private void launch() throws IOException {
        if (isProcessAlive()) return;
        state = State.STARTING;
        progress = -1;
        message = "Starting the backend, agent and opencode…";
        trimLog();
        appendLog("[android] starting Linux environment");
        List<String> cmd = new ArrayList<>();
        cmd.add("/bin/bash");
        cmd.add("/opt/wireup/android/start.sh");
        ProcessBuilder pb = processBuilder(cmd);
        pb.redirectErrorStream(true);
        Process started = pb.start();
        synchronized (this) {
            process = started;
        }
        // Copy the environment's output to runtime.log and to logcat
        // (adb logcat -s WireUpLinux) so it can be read without root.
        Thread pump = new Thread(() -> {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(started.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) {
                    Log.i("WireUpLinux", line);
                    appendLog(line);
                }
            } catch (IOException ignored) {}
        }, "wireup-runtime-log");
        pump.setDaemon(true);
        pump.start();
    }

    private void waitUntilReady() throws InterruptedException {
        long deadline = System.currentTimeMillis() + 10 * 60 * 1000L;
        while (System.currentTimeMillis() < deadline) {
            if (!isProcessAlive()) {
                state = State.FAILED;
                message = "The Linux environment stopped unexpectedly. Open the log for details.";
                return;
            }
            String health = fetch(UI_ORIGIN + "/__wireup_health", 2500);
            if (health != null) {
                lastHealth = health;
                if (health.contains("\"backend\":{\"up\":true")) {
                    state = State.RUNNING;
                    message = "Running";
                    keepWatching();
                    return;
                }
                message = "Waiting for the backend to start…";
            }
            Thread.sleep(1000);
        }
        // The UI server shows its own "backend unavailable" page with details.
        state = State.RUNNING;
        message = "Running (backend slow to start)";
        keepWatching();
    }

    private void keepWatching() throws InterruptedException {
        while (isProcessAlive()) {
            Thread.sleep(15000);
            String health = fetch(UI_ORIGIN + "/__wireup_health", 2500);
            if (health != null) lastHealth = health;
        }
        if (state == State.RUNNING) {
            state = State.FAILED;
            message = "The Linux environment stopped. Open the log for details.";
        }
    }

    public synchronized boolean isProcessAlive() {
        if (process == null) return false;
        try {
            process.exitValue();
            return false;
        } catch (IllegalThreadStateException running) {
            return true;
        }
    }

    public synchronized void stop() {
        if (process != null) {
            int pid = pidOf(process);
            if (pid > 0) android.os.Process.sendSignal(pid, OsConstants.SIGTERM);
            try {
                for (int i = 0; i < 30 && isProcessAlive(); i++) Thread.sleep(100);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            process.destroy();
            process = null;
        }
        state = State.IDLE;
    }

    private static int pidOf(Process p) {
        try {
            java.lang.reflect.Field f = p.getClass().getDeclaredField("pid");
            f.setAccessible(true);
            return f.getInt(p);
        } catch (Throwable ignored) {
            return -1;
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    public static String fetch(String url, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            if (conn.getResponseCode() / 100 != 2) return null;
            try (InputStream in = conn.getInputStream()) {
                return readAll(in);
            }
        } catch (IOException e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public String tailLog(int maxBytes) {
        StringBuilder out = new StringBuilder();
        File[] sources = {
            logFile,
            new File(home, "wireup-data/logs/backend.log"),
            new File(home, "wireup-data/logs/agent.log"),
            new File(home, "wireup-data/logs/ui.log"),
            new File(home, "wireup-data/logs/arduino-setup.log"),
        };
        for (File f : sources) {
            if (!f.isFile()) continue;
            out.append("==== ").append(f.getName()).append(" ====\n").append(tail(f, maxBytes)).append("\n\n");
        }
        return out.toString();
    }

    private static String tail(File f, int maxBytes) {
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            long len = raf.length();
            long start = Math.max(0, len - maxBytes);
            raf.seek(start);
            byte[] buf = new byte[(int) (len - start)];
            raf.readFully(buf);
            return new String(buf, StandardCharsets.UTF_8);
        } catch (IOException e) {
            return "";
        }
    }

    private void trimLog() {
        if (logFile.length() > 2 * 1024 * 1024) {
            String keep = tail(logFile, 256 * 1024);
            try { writeFile(logFile, keep); } catch (IOException ignored) {}
        }
    }

    private final Object logLock = new Object();

    public void appendLog(String line) {
        if (line.startsWith("[android]")) Log.i(TAG, line);
        synchronized (logLock) {
            try (FileOutputStream out = new FileOutputStream(logFile, true)) {
                out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {}
        }
    }

    private static String readAll(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[8192];
            int n;
            while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
        }
        return sb.toString();
    }

    private static String readFile(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            return readAll(in);
        }
    }

    private static void writeFile(File f, String text) throws IOException {
        ensureParent(f);
        try (OutputStream out = new FileOutputStream(f)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void ensureParent(File f) {
        File parent = f.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
    }

    private static void copyFile(File from, File to) throws IOException {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
        try { Os.chmod(to.getAbsolutePath(), Os.stat(from.getAbsolutePath()).st_mode & 07777); } catch (ErrnoException ignored) {}
    }

    private static void chmod(File f, int mode) throws ErrnoException {
        Os.chmod(f.getAbsolutePath(), mode);
    }

    private static void chmodQuietly(File f, int mode) {
        try { chmod(f, mode); } catch (ErrnoException ignored) {}
    }

    private static void deleteQuietly(File f) {
        try {
            StructStat st = Os.lstat(f.getAbsolutePath());
            if (OsConstants.S_ISDIR(st.st_mode)) deleteTree(f);
            else Os.remove(f.getAbsolutePath());
        } catch (ErrnoException ignored) {}
    }

    /** Recursive delete that never follows symlinks out of the tree. */
    static void deleteTree(File f) {
        StructStat st;
        try {
            st = Os.lstat(f.getAbsolutePath());
        } catch (ErrnoException missing) {
            return;
        }
        if (OsConstants.S_ISDIR(st.st_mode)) {
            try { Os.chmod(f.getAbsolutePath(), 0700); } catch (ErrnoException ignored) {}
            String[] names = f.list();
            if (names != null) for (String name : names) deleteTree(new File(f, name));
        }
        try { Os.remove(f.getAbsolutePath()); } catch (ErrnoException ignored) {}
    }
}
