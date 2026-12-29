// Installed before the main UI. Never transmit exception text, full URLs or arbitrary stacks.
(() => {
  if (location.hostname !== '127.0.0.1') return;
  let sentAt = 0;
  function report(error, file, line, column) {
    try {
      if (Date.now()-sentAt < 30000) return;
      const type = ['Error','TypeError','SyntaxError','RangeError','ReferenceError','URIError','AggregateError'].includes(error?.name) ? error.name : 'Error';
      if (!file && typeof error?.stack === 'string') {
        for (const row of error.stack.split('\n').slice(1,16)) {
          const m = /(https?:\/\/[^\s()]+?\.js):(\d+):(\d+)/.exec(row);
          if (m && new URL(m[1]).origin === location.origin) {
            file=m[1]; line=Number(m[2]); column=Number(m[3]); break;
          }
        }
      }
      const url = file ? new URL(file,location.origin) : null;
      if (url && url.origin !== location.origin) return;
      const name = url && /^\/[a-z0-9-]+\.js$/i.test(url.pathname) ? url.pathname.slice(1) : '';
      sentAt = Date.now();
      void fetch('/api/fault-reports/browser', {method:'POST', keepalive:true,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({type,file:name,line:Number(line)||0,column:Number(column)||0})}).catch(()=>{});
    } catch { /* Never turn reporting into another page error. */ }
  }
  window.addEventListener('error',e=>report(e.error,e.filename,e.lineno,e.colno));
  window.addEventListener('unhandledrejection',e=>report(e.reason));
})();
