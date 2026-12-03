#!/usr/bin/env bash
# The TEST copy of OrdexaGo (test.ordexago.com) on the same server as live, fully separate:
#   - code in /opt/ordexago-test (branch `test`), service `ordexago-test` on 127.0.0.1:8090
#   - its own MongoDB on 127.0.0.1:27017 (this machine only), own database user; never the live Oracle database
#   - its own secrets (JWT, credential encryption) generated here; no Shopify, courier, email or WhatsApp keys
#   - SANDBOX=1: every outbound call is blocked except webhooks to the app side
#   - capped so it can't starve live: CPU ≤ 1 of 4 cores at low priority, memory ≤ 1 GB (MongoDB ≤ 1.5 GB)
# Run by GitHub Actions on every push to `test`. Never touches /opt/ordexago or the `ordexago` service.
set -euo pipefail
T=/opt/ordexago-test
SEC=/opt/ordexago-test-secrets
ENVF="$T/backend/.env"
cd "$T"

echo "== 1. MongoDB for the test copy"
if ! command -v mongod >/dev/null; then
  curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | sudo gpg --batch --yes -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
  echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" | sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list >/dev/null
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq mongodb-org >/dev/null
fi
sudo mkdir -p /etc/systemd/system/mongod.service.d
sudo tee /etc/systemd/system/mongod.service.d/limits.conf >/dev/null <<'UNIT'
[Service]
MemoryMax=1536M
CPUQuota=100%
Nice=10
IOWeight=20
UNIT
sudo mkdir -p "$SEC" && sudo chown "$USER":"$USER" "$SEC" && chmod 700 "$SEC"
FIRST=0
if [ ! -f "$SEC/mongo.env" ]; then
  FIRST=1
  printf 'MONGO_ADMIN_PW=%s\nMONGO_APP_PW=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > "$SEC/mongo.env"
  chmod 600 "$SEC/mongo.env"
fi
# shellcheck disable=SC1091
. "$SEC/mongo.env"
# Local only, small cache; authorization on.
sudo tee /etc/mongod.conf >/dev/null <<'CONF'
storage:
  dbPath: /var/lib/mongodb
  wiredTiger:
    engineConfig:
      cacheSizeGB: 0.5
systemLog:
  destination: file
  logAppend: true
  path: /var/log/mongodb/mongod.log
net:
  port: 27017
  bindIp: 127.0.0.1
processManagement:
  timeZoneInfo: /usr/share/zoneinfo
security:
  authorization: enabled
CONF
sudo systemctl daemon-reload
sudo systemctl enable -q mongod
sudo systemctl restart mongod
for i in $(seq 1 30); do mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1 && break; sleep 2; done
# First run: create the admin (localhost exception) and the app's own user, limited to its own database.
if ! mongosh --quiet -u ox_admin -p "$MONGO_ADMIN_PW" --authenticationDatabase admin --eval 'db.runCommand({ping:1}).ok' >/dev/null 2>&1; then
  mongosh --quiet admin --eval "db.createUser({user:'ox_admin', pwd:'$MONGO_ADMIN_PW', roles:['root']})" >/dev/null
fi
mongosh --quiet -u ox_admin -p "$MONGO_ADMIN_PW" --authenticationDatabase admin --eval "
  const d = db.getSiblingDB('ordexago_test');
  if (!d.getUser('ordexago_test')) d.createUser({user:'ordexago_test', pwd:'$MONGO_APP_PW', roles:[{role:'readWrite', db:'ordexago_test'}]});
" >/dev/null
echo "MongoDB ready (local, own users)"

echo "== 2. Settings for the test copy (own secrets, no live credentials)"
if [ ! -f "$ENVF" ]; then
  cat > "$ENVF" <<ENV
NODE_ENV=production
PORT=8090
HOST=127.0.0.1
SANDBOX=1
BIOMETRIC_PORT=off
MONGODB_URI=mongodb://ordexago_test:$MONGO_APP_PW@127.0.0.1:27017/ordexago_test?authSource=ordexago_test
JWT_SECRET=$(openssl rand -hex 32)
CREDENTIALS_KEY=$(openssl rand -hex 32)
APP_URL=https://test.ordexago.com
DB_POOL_SIZE=5
ENV
  chmod 600 "$ENVF"
fi
# Photos / videos from the app are files on disk here (not in the database).
sudo mkdir -p /opt/ordexago-test-media && sudo chown "$USER":"$USER" /opt/ordexago-test-media && chmod 700 /opt/ordexago-test-media
grep -q '^MEDIA_DIR=' "$ENVF" || echo "MEDIA_DIR=/opt/ordexago-test-media" >> "$ENVF"
# Never a live credential here: fail if any key from the live list appears.
if grep -qE '^(BREVO_API_KEY|RESEND_API_KEY|SMTP_PASS|GEMINI_API_KEY|GOOGLE_CLIENT_SECRET|META_APP_SECRET|BACKUP_KEY)=' "$ENVF" || grep -q 'oraclecloud' "$ENVF"; then
  echo "STOP: a live credential is in the test settings"; exit 1
fi
if [ -n "${TEST_ADMIN_EMAIL:-}" ]; then
  grep -q '^SUPERADMIN_EMAILS=' "$ENVF" && sed -i "s#^SUPERADMIN_EMAILS=.*#SUPERADMIN_EMAILS=$TEST_ADMIN_EMAIL#" "$ENVF" || echo "SUPERADMIN_EMAILS=$TEST_ADMIN_EMAIL" >> "$ENVF"
fi

echo "== 3. Build (low priority)"
nice -n 15 npm run build >/dev/null 2>&1 || { echo "build failed"; nice -n 15 npm run build 2>&1 | tail -30; exit 1; }

echo "== 4. Service (capped: 1 core, 1 GB, low priority)"
sudo tee /etc/systemd/system/ordexago-test.service >/dev/null <<UNIT
[Unit]
Description=OrdexaGo TEST copy (sandbox)
After=network-online.target mongod.service
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$T
EnvironmentFile=$ENVF
ExecStart=$(command -v node) --max-old-space-size=768 backend/src/server.js
Restart=always
RestartSec=10
MemoryMax=1G
CPUQuota=100%
Nice=10
IOWeight=20
LimitNOFILE=8192

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable -q ordexago-test
sudo systemctl restart ordexago-test
for i in $(seq 1 30); do sleep 2; curl -fsS http://127.0.0.1:8090/api/health >/dev/null && break; done
curl -fsS http://127.0.0.1:8090/api/health >/dev/null && echo "test copy running" || { echo "test copy didn't start"; sudo journalctl -u ordexago-test -n 40 --no-pager; exit 1; }

echo "== 5. Admin login and made-up data"
(cd backend && set -a && . ./.env && set +a && TEST_ADMIN_EMAIL="${TEST_ADMIN_EMAIL:-}" TEST_ADMIN_PASSWORD="${TEST_ADMIN_PASSWORD:-}" node scripts/testSetup.js)

echo "== 6. Web address test.ordexago.com"
IP=$(curl -fsS https://api.ipify.org || true)
DNS=$(dig +short test.ordexago.com A | tail -1 || true)
if [ ! -f /etc/nginx/sites-available/ordexago-test ]; then
  sudo tee /etc/nginx/sites-available/ordexago-test >/dev/null <<'NGX'
server {
  listen 80;
  server_name test.ordexago.com;
  client_max_body_size 100m;
  location / {
    proxy_pass http://127.0.0.1:8090;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 180s;
  }
}
NGX
  sudo ln -sf /etc/nginx/sites-available/ordexago-test /etc/nginx/sites-enabled/ordexago-test
  if sudo nginx -t 2>/dev/null; then sudo systemctl reload nginx; else sudo rm -f /etc/nginx/sites-enabled/ordexago-test; echo "nginx rejected the test site — removed"; fi
fi
# Uploads up to 300 MB on the test site: nginx keeps the incoming body on disk (not memory) and passes it on
# when complete; slow phone uploads get time. Only the test site's file is changed.
if [ -f /etc/nginx/sites-available/ordexago-test ] && ! grep -q 'client_max_body_size 310m' /etc/nginx/sites-available/ordexago-test; then
  sudo cp /etc/nginx/sites-available/ordexago-test /tmp/ordexago-test.nginx.bak
  sudo sed -i 's/client_max_body_size 100m;/client_max_body_size 310m;\n  client_body_timeout 120s;\n  proxy_send_timeout 300s;/' /etc/nginx/sites-available/ordexago-test
  sudo sed -i 's/proxy_read_timeout 180s;/proxy_read_timeout 300s;/' /etc/nginx/sites-available/ordexago-test
  if sudo nginx -t 2>/dev/null; then sudo systemctl reload nginx && echo "test site: uploads up to 310 MB"; else sudo cp /tmp/ordexago-test.nginx.bak /etc/nginx/sites-available/ordexago-test; echo "nginx rejected the change — put back"; fi
fi
if [ -n "$DNS" ] && [ "$DNS" = "$IP" ]; then
  if ! sudo test -d /etc/letsencrypt/live/test.ordexago.com; then
    sudo certbot --nginx -d test.ordexago.com --redirect --agree-tos -m admin@ordexago.com -n >/dev/null 2>&1 && echo "HTTPS certificate issued" || echo "certificate failed (DNS not ready?)"
  fi
  echo "test.ordexago.com points here: OK"
else
  echo "test.ordexago.com DNS not pointing here yet (A record needed)"
fi

echo "== 7. Live untouched"
systemctl is-active ordexago >/dev/null && echo "live service: active" || echo "live service: NOT ACTIVE"
echo "memory: $(free -m | awk '/Mem:/ {print $3" MB used of "$2}')"
systemctl show ordexago-test -p MemoryCurrent --value | awk '{printf "test copy memory: %d MB\n", $1/1048576}'
sudo journalctl -u ordexago-test --since "-10 min" --no-pager 2>/dev/null | grep -E "running|Migration|failed|sandbox|app-api|app-webhooks" | tail -30 || true

echo "== 8. API self-test (made-up data; temporary keys switched off at the end)"
(cd backend && set -a && . ./.env && set +a && EXAMPLES=1 timeout 900 node scripts/apiSelfTest.js) || echo "self-test did not finish"
sudo journalctl -u ordexago-test --since "-20 min" --no-pager 2>/dev/null | grep -E "\[app-api\]|\[app-webhooks\]|\[sandbox\]" | tail -20 || true

echo "== 9. Read-only checks (DNS, disk, web server limits)"
bash "$T/deploy/test/diag.sh" || true

echo "== 10. Screens clicked through in a headless browser (temporary admin, made-up data)"
U=/opt/ordexago-uicheck
if [ ! -d "$U/node_modules/playwright" ]; then
  sudo mkdir -p "$U" && sudo chown "$USER":"$USER" "$U"
  (cd "$U" && echo '{"private":true}' > package.json && nice -n 15 npm i -s --no-audit --no-fund playwright@1.49.1 >/dev/null 2>&1 && sudo "$U/node_modules/.bin/playwright" install-deps chromium >/dev/null 2>&1; nice -n 15 "$U/node_modules/.bin/playwright" install chromium >/dev/null 2>&1) || echo "browser install failed"
fi
# Capped like the test copy: 1 core, 2 GB, low priority — live keeps its share.
sudo systemd-run --quiet --scope -p CPUQuota=100% -p MemoryMax=2G -- sudo -u "$USER" HOME="$HOME" bash -c "cd '$T/backend' && set -a && . ./.env && set +a && NODE_PATH='$U/node_modules' nice -n 15 timeout 900 node scripts/uiCheck.js" || echo "UI check did not finish"
