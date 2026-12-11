const PUBLIC_HOST = 'thuxk.pages.dev';

export default {
  fetch(request, env) {
    if (new URL(request.url).hostname !== PUBLIC_HOST) {
      return new Response('Not found', { status: 404 });
    }
    return env.NEXTTHUXK.fetch(request);
  },
};
