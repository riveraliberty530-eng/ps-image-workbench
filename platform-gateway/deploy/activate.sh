#!/bin/bash
set -euo pipefail
release=$(realpath "$1")
[[ $release == /opt/pswb-gateway/releases/* && -f $release/platform-gateway/gateway.mjs ]]
root=/opt/pswb-gateway
stage=$release/platform-gateway/deploy
site=${PSWB_NGINX_SITE:-/etc/nginx/conf.d/pswb.conf}
public_origin=${PSWB_PUBLIC_ORIGIN:-}
if [[ -z $public_origin || $public_origin != https://* ]]; then
  echo "Set PSWB_PUBLIC_ORIGIN to your own https origin, for example https://platform.example.com" >&2
  exit 1
fi
snippet=/etc/nginx/snippets/pswb-gateway.conf
back=/var/backups/pswb-gateway/$(date -u +%Y%m%dT%H%M%SZ)
install -d -m 700 "$back"
cp -p -- "$site" "$back/$(basename "$site")"
for f in "$snippet" /etc/systemd/system/pswb-gateway.service; do
  if [[ -f $f ]]; then cp -p -- "$f" "$back/"; fi
done
readlink "$root/current" > "$back/previous-release" || true
if ! id pswb-gateway >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir /var/lib/pswb-gateway --shell /usr/sbin/nologin pswb-gateway
fi
install -d -m 755 "$root/bin"
install -m 700 "$stage/configure-alternate.py" "$root/bin/configure-alternate.py"
if [[ ! -x $root/bin/node ]]; then
  if ! command -v node >/dev/null; then
    echo "Install Node.js 22 and make it available as node, or place it at $root/bin/node" >&2
    exit 1
  fi
  install -m 755 "$(command -v node)" "$root/bin/node"
fi
test -s /etc/pswb-gateway/providers.json
"$root/bin/node" --check "$release/platform-gateway/gateway.mjs"
ln -sfnT "$release" "$root/next"
mv -Tf "$root/next" "$root/current"
install -m 644 "$stage/pswb-gateway.service" /etc/systemd/system/pswb-gateway.service
systemctl daemon-reload
systemctl enable pswb-gateway.service
systemctl restart pswb-gateway.service
for i in {1..20}; do if curl -fsS --max-time 2 http://127.0.0.1:18462/health >/dev/null 2>&1; then break; fi; sleep 0.3; done
curl -fsS --max-time 3 http://127.0.0.1:18462/health
install -m 644 "$stage/nginx-location.conf" "$snippet"
python3 - "$site" <<'PY'
import pathlib,sys,os,shutil
p=pathlib.Path(sys.argv[1])
text=p.read_text()
anchor=os.environ.get("PSWB_NGINX_ANCHOR","")
new="    include /etc/nginx/snippets/pswb-gateway.conf;"
if new not in text:
    if not anchor or text.count(anchor)!=1: raise SystemExit("Set PSWB_NGINX_ANCHOR to the unique line that should precede the gateway include")
    temp=p.with_name(p.name+".pswb-new")
    with temp.open("x") as f: f.write(text.replace(anchor,anchor+"\n"+new))
    shutil.copymode(p,temp)
    os.replace(temp,p)
PY
route_ready() {
  for i in {1..12}; do
    if curl -fsS --max-time 5 "$public_origin/pswb/health" 2>/dev/null | grep -q '"service":"pswb-gateway"'; then return 0; fi
    sleep 0.5
  done
  return 1
}
if ! nginx -t || ! systemctl reload nginx || ! route_ready; then
  cp -p -- "$back/$(basename "$site")" "$site"
  if [[ -f $back/pswb-gateway.conf ]]; then cp -p -- "$back/pswb-gateway.conf" "$snippet"; fi
  nginx -t && systemctl reload nginx
  exit 1
fi
printf '\nbackup=%s\n' "$back"
