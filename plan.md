# Analyze: 每日新闻标题与链接

- Run `wd`, stage `analyze`; task: 采这个站每天的新闻标题与链接。
- Inputs: only `goal` (the flow's default text) plus empty `feed_url` / `list_url`; memory is empty — no site address, credentials, or page structure is given.
- "这个站" is a placeholder: inputs name no concrete host, feed, or list page, so there is nothing safe to fetch.
- Conclusion: `needs_login` — a person must supply the site before collection can proceed. Do not guess a URL, host, or CSS selector (avoids fetch hitting the wrong site).
- `allowed_host`: RFC 2606 placeholder `example.com`; a person replaces it with the real host.
- `fields`: `title` + `url` only (the task wants titles and links); `heat` / `time` are out of scope.
- Downstream `check` (plan-rules.mjs) fails `needs_login` on purpose; the run stops at `check` and `fetch` never touches the network — the intended safe behavior.
- A person must give: the real host, plus either a feed URL or a list URL with a one-item selector (and credentials/export if the site needs login).
