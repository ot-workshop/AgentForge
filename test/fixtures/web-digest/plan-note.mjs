// The L2 note an analyze run writes about a site (#41): the plan as JSON, named by
// the site. The subject is the site, never the port or the run that wrote it.
export const planNote = (s) => ({
  layer: 'L2',
  title: 'collect plan 127.0.0.1',
  reason: 'feed of the day',
  content: JSON.stringify({ kind: 'ok:feed', allowed_host: '127.0.0.1', feed_url: s.url('/feed.xml'), fields: ['title', 'url'] }),
});
