# ChannelMe stream proxy (Cloudflare Worker, free)

Some channels say **"no CORS permission"**: their servers tell browsers not to let other websites play them.
http:// channels are blocked on https sites too. This small Worker fetches those streams for the site,
so they play in ChannelMe. It also sends the Referer / User-Agent headers some channels need, like VLC does.

Only the ChannelMe site can use your Worker (see `DEFAULT_ALLOWED_ORIGINS` in `worker.js`).
The free Cloudflare plan allows 100,000 requests a day, plenty for one person watching.

## Set it up (works from a phone)

1. Copy the code: open
   <https://raw.githubusercontent.com/Prathik-2002/ChannelMe/main/proxy/worker.js>,
   select all and copy.
2. Go to <https://dash.cloudflare.com/sign-up> and create a free account (or log in).
3. In the menu open **Workers & Pages** (under Compute), then **Create** → **Create Worker**
   (choose the "Hello World" starter if asked). Name it `channelme-proxy` and tap **Deploy**.
4. Tap **Edit code**, delete everything in `worker.js`, paste the copied code, and tap **Deploy**.
5. Copy your Worker's address, it looks like `https://channelme-proxy.<your-name>.workers.dev`.
6. Open ChannelMe with that address added, once:
   `https://prathik-2002.github.io/ChannelMe/?proxy=https://channelme-proxy.<your-name>.workers.dev`
   (or in the player: Settings ⚙ → Stream proxy → Set proxy URL).

ChannelMe then tries each channel directly first and, if the browser blocks it, retries through
the proxy automatically and remembers that channel for next time. http:// channels go straight
through the proxy.

To use the proxy on every device without setting it each time, put the address in
`DEFAULT_PROXY` at the top of `app.js`.
