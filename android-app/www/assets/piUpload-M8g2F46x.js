async function e(e,t){if(t.length!==0){await e.sendAndWaitForPrompt(`
`,4e3),await e.sendAndWaitForPrompt(`mount -o remount,rw / 2>/dev/null; true
`,6e3);for(let{path:n,content:r}of t){let t=n.substring(0,n.lastIndexOf(`/`));t&&await e.sendAndWaitForPrompt(`mkdir -p ${t}\n`,6e3);let i=`VELXIO_${Math.random().toString(36).slice(2,10).toUpperCase()}`,a=r.replace(/\r\n/g,`
`).replace(/\r/g,`
`);e.sendSerialText(`cat > ${n} << '${i}'\n`);let o=`${a}\n`;for(let t=0;t<o.length;t+=256)e.sendSerialText(o.slice(t,t+256)),await new Promise(e=>setTimeout(e,25));await e.sendAndWaitForPrompt(`${i}\n`,8e3),(n.endsWith(`.py`)||n.endsWith(`.sh`))&&await e.sendAndWaitForPrompt(`chmod +x ${n}\n`,5e3)}}}export{e as uploadFilesToPi};