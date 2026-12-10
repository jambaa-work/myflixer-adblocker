// A timeout applies while waiting for headers or the next bytes, not to the
// lifetime of a movie transfer. A healthy multi-gigabyte response may take hours.
export async function fetchMedia(url, options = {}, timeoutMs = 30000) {
  const timeout = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const expire = () => timeout.abort(new Error('The video server stopped responding.'));
  let timer = setTimeout(expire, timeoutMs);
  let response;
  try { response = await fetch(url, { ...options, signal }); }
  finally { clearTimeout(timer); }
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      timer = setTimeout(expire, timeoutMs);
      try {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      } catch (error) { controller.error(error); }
      finally { clearTimeout(timer); }
    },
    async cancel(reason) { clearTimeout(timer); await reader.cancel(reason).catch(() => {}); },
  });
  const monitored = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  Object.defineProperty(monitored, 'url', { value: response.url });
  return monitored;
}
