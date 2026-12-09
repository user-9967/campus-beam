export function onRequestGet() {
  return new Response('google-site-verification: google6e5496c9f71d4a31.html', {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
