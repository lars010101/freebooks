# Reaching freeBooks from other devices

freeBooks speaks plain HTTP and, by default, listens on this computer only (`127.0.0.1`). To use it from a phone, a laptop or an office, keep it that way and put something in front that adds HTTPS. Never set `FREEBOOKS_BIND` to a network address without one: passwords, session cookies and the books would cross the network unencrypted. freeBooks warns about this in its log when it starts.

Pick one recipe.

| | Who can reach it | Open port on the router | Sees your traffic |
|---|---|---|---|
| **1. Tailscale** (recommended) | only your own devices, signed in to your tailnet | none | nobody: end-to-end encrypted |
| **2. Caddy** | anyone on the internet who has the address (then sign-in) | 80 and 443 | nobody |
| **3. Cloudflare Tunnel** | anyone on the internet (then sign-in), or only people you allow with Cloudflare Access | none | Cloudflare: HTTPS ends at their servers |

In all three, freeBooks still asks everyone to sign in. Turn on two-step sign-in (account menu → Two-step sign-in) for every person who can reach it from outside.

## 1. Tailscale

1. Install Tailscale on this computer and on each device that should reach freeBooks; sign in to the same tailnet.
2. In the Tailscale admin console, turn on **MagicDNS** and **HTTPS certificates** (DNS page).
3. On this computer:

   ```sh
   tailscale serve --bg 3000
   ```

   It prints the address, like `https://books-pc.tail1234.ts.net`.
4. Tell freeBooks that name, then restart it:

   ```sh
   FREEBOOKS_ALLOWED_HOSTS=books-pc.tail1234.ts.net
   ```

`FREEBOOKS_BIND` stays `127.0.0.1`. Stop sharing with `tailscale serve reset`.

## 2. Caddy

You need a domain name (e.g. `books.example.com`) pointing at your public IP address, and ports 80 and 443 forwarded on the router to this computer. Caddy fetches and renews the certificate itself.

`/etc/caddy/Caddyfile`:

```
books.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

Then `sudo systemctl reload caddy`, set `FREEBOOKS_ALLOWED_HOSTS=books.example.com` and restart freeBooks.

## 3. Cloudflare Tunnel

You need a domain on Cloudflare. No port is opened on the router.

```sh
cloudflared tunnel login
cloudflared tunnel create freebooks
cloudflared tunnel route dns freebooks books.example.com
```

`~/.cloudflared/config.yml`:

```yaml
tunnel: freebooks
credentials-file: /home/you/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: books.example.com
    service: http://localhost:3000
  - service: http_status:404
```

Run `cloudflared tunnel run freebooks` (or install it as a service with `cloudflared service install`), set `FREEBOOKS_ALLOWED_HOSTS=books.example.com` and restart freeBooks. Cloudflare decrypts the traffic on its servers; choose Tailscale or Caddy if that matters to you.

## What freeBooks does behind a proxy

- It believes the proxy's `X-Forwarded-For` and `X-Forwarded-Proto` only when the proxy connects from this computer (loopback). Nobody else can claim HTTPS or another address.
- Over HTTPS the session cookie is marked `Secure` and the answer carries `Strict-Transport-Security`.
- Sign-in brakes count the browser's address, not the proxy's.
- A request that came through a proxy, or names a host other than `localhost`, is never treated as "this computer": the first-run owner setup asks for the setup code printed in freeBooks' log.

## Check it

From another device, open the address and sign in. In the browser's developer tools (Application → Cookies), `fb_session` should show **Secure**. If it doesn't, the proxy isn't sending `X-Forwarded-Proto: https`, or isn't on this computer.
