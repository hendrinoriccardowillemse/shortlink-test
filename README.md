# shortlink-test

A small link shortener: you paste a long URL, get a short code, and the short link redirects to the original while counting clicks. It is a throwaway test app, built to take one real system through the whole DevSecOps life cycle with hendrino-skills, from planning to production on Azure, and to find what the skills miss. Its users are anyone who opens a short link, plus whoever creates links. It holds long URLs, short codes and click counts. Whether it has accounts, and so any personal data, is decided in planning.

## Development

Needs Node.js 24 or later.

```sh
npm install
npm run typecheck
npm test        # starts an in-memory Azurite and runs the app in-process against it
npm run build   # compiles to dist/
npm run check   # all three; the pre-push hook runs this
git config core.hooksPath .githooks   # once per clone, to turn the hook on
```

Configuration comes from the environment; see `.env.example`. None of it is secret: the app reaches Table Storage through its managed identity and holds no keys.
