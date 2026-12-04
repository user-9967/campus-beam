export function onRequestGet() {
  return new Response('{"mode":"edge-p2p","ok":true}', {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
