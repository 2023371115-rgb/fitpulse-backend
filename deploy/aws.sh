#!/usr/bin/env bash
# FitPulse · instala o actualiza todo el sistema en una instancia AWS EC2 (Ubuntu 24.04 o más reciente).
#
#   curl -fsSL https://raw.githubusercontent.com/2023371115-rgb/fitpulse-backend/main/deploy/aws.sh | sudo bash
#
# Deja en la misma instancia:
#   - MariaDB (compatible con MySQL) con la base "fitpulse_cloud"
#   - API Node.js + Express como servicio systemd (fitpulse-api, puerto 3000 interno)
#   - Web Angular compilada, servida por nginx en los puertos 80 (HTTP) y 443 (HTTPS)
#   - nginx reenvía /api y /uploads a la API
#   - Certificado HTTPS gratuito de Let's Encrypt para <ip-con-guiones>.sslip.io (o DOMAIN=tu.dominio)
#     El navegador solo registra el service worker de la PWA (modo sin conexión e
#     instalación) en HTTPS, por eso la web se sirve también en el puerto 443.
# Se puede volver a correr cuantas veces sea: actualiza el código y conserva datos y contraseñas.
set -euo pipefail

BRANCH="${BRANCH:-main}"
DOMAIN="${DOMAIN:-}"   # vacío: se usa <ip-con-guiones>.sslip.io
HTTPS="${HTTPS:-1}"    # HTTPS=0 para no pedir certificado
WEB_BRANCH="${WEB_BRANCH:-$BRANCH}"
GH="https://github.com/2023371115-rgb"
APP=/opt/fitpulse
WEB_ROOT=/var/www/fitpulse
SECRETS=/etc/fitpulse/secrets.env
DB_NAME=fitpulse_cloud
DB_USER=fitpulse_app

log() { printf '\n\033[1;32m== %s\033[0m\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Ejecuta con sudo"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
# Sin preguntas interactivas: el script llega por "curl | bash" y cualquier pregunta
# leería el resto del script como respuesta.
export NG_CLI_ANALYTICS=false CI=true

log "1/9 Deteniendo la versión anterior (si existe)"
# La primera versión de prueba corría como servicio "fitpulse" en el puerto 80.
systemctl disable --now fitpulse 2>/dev/null || true

log "2/9 Memoria swap de 1 GB (compilar Angular en una t3.micro)"
FREE_MB=$(df -Pm / | awk 'NR==2 {print $4}')
echo "Espacio libre en disco: ${FREE_MB} MB"
NEED_MB=1800; swapon --show | grep -q /swapfile && NEED_MB=1100   # la swap ya ocupa su espacio
[ "$FREE_MB" -ge "$NEED_MB" ] || { echo "Se necesitan al menos ${NEED_MB} MB libres. Amplía el volumen EBS de la instancia."; exit 1; }
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

log "3/9 Paquetes: Node.js, MariaDB, nginx, git"
apt-get update -qq </dev/null
apt-get install -y -qq nodejs npm mariadb-server nginx git curl certbot >/dev/null </dev/null
systemctl enable --now mariadb nginx >/dev/null
node -v

log "4/9 Credenciales (se generan una sola vez)"
mkdir -p /etc/fitpulse && chmod 700 /etc/fitpulse
if [ ! -f "$SECRETS" ]; then
  cat > "$SECRETS" <<EOV
DB_PASSWORD=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -hex 32)
ADMIN_PASSWORD=$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 12)
EOV
  chmod 600 "$SECRETS"
fi
# shellcheck disable=SC1090
. "$SECRETS"
mysql -e "CREATE DATABASE IF NOT EXISTS \`$DB_NAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
          CREATE USER IF NOT EXISTS '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASSWORD';
          ALTER USER '$DB_USER'@'localhost' IDENTIFIED BY '$DB_PASSWORD';
          GRANT ALL ON \`$DB_NAME\`.* TO '$DB_USER'@'localhost'; FLUSH PRIVILEGES;"

log "5/9 Código desde GitHub (rama $BRANCH)"
id fitpulse >/dev/null 2>&1 || useradd -r -m -d "$APP" -s /usr/sbin/nologin fitpulse
mkdir -p "$APP"
# El código pertenece al usuario "fitpulse" y el script corre como root: Git lo permite solo así.
git config --global --get-all safe.directory | grep -qx "$APP/backend" || git config --global --add safe.directory "$APP/backend"
git config --global --get-all safe.directory | grep -qx "$APP/frontend" || git config --global --add safe.directory "$APP/frontend"
fetch() { # repo rama destino
  if [ -d "$3/.git" ]; then
    git -C "$3" fetch -q --depth 1 origin "$2" && git -C "$3" checkout -q -B "$2" FETCH_HEAD
  else
    rm -rf "$3" && git clone -q --depth 1 -b "$2" "$GH/$1.git" "$3"
  fi
}
fetch fitpulse-backend "$BRANCH" "$APP/backend" </dev/null
fetch fitpulse-frontend "$WEB_BRANCH" "$APP/frontend" </dev/null

log "6/9 API (Node.js + Express)"
cd "$APP/backend"
cat > .env <<EOV
PORT=3000
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=$DB_USER
DB_PASSWORD=$DB_PASSWORD
DB_NAME=$DB_NAME
DB_SSL=false
JWT_SECRET=$JWT_SECRET
SEED_ADMIN_PASSWORD=$ADMIN_PASSWORD
EXTERNAL_SEARCH_PROVIDER=duckduckgo
DEPLOY_FRONTEND=AWS EC2 (nginx)
DEPLOY_BACKEND=AWS EC2 (Node.js)
DEPLOY_DATABASE=MariaDB en AWS EC2
EOV
chmod 600 .env
npm ci --omit=dev --no-audit --no-fund --loglevel=error </dev/null
node migrate.js </dev/null
if [ ! -f /etc/fitpulse/.seeded ]; then
  node scripts/seed.js </dev/null && touch /etc/fitpulse/.seeded
fi
mkdir -p uploads
chown -R fitpulse:fitpulse "$APP/backend"
cat > /etc/systemd/system/fitpulse-api.service <<'UNIT'
[Unit]
Description=FitPulse API (Node.js + Express)
After=network.target mariadb.service
# Wants (no Requires): si MariaDB se detiene o reinicia, la API sigue viva, responde 500 mientras
# tanto y su pool se reconecta solo. Con Requires, systemd detenía también la API y no la volvía
# a levantar (defecto D-16 encontrado en la Práctica 12, prueba RES-04 "bd-caida").
Wants=mariadb.service
StartLimitIntervalSec=0

[Service]
User=fitpulse
WorkingDirectory=/opt/fitpulse/backend
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable fitpulse-api >/dev/null
systemctl restart fitpulse-api

log "7/9 Web (Angular) — compilando, tarda unos minutos"
cd "$APP/frontend"
npm ci --no-audit --no-fund --loglevel=error </dev/null
NODE_OPTIONS=--max-old-space-size=1536 npx ng build --configuration production </dev/null
mkdir -p "$WEB_ROOT"
rm -rf "${WEB_ROOT:?}"/*
cp -r dist/frontend/. "$WEB_ROOT/"
# Libera espacio: las dependencias de compilación ya no hacen falta.
rm -rf node_modules .angular
npm cache clean --force >/dev/null 2>&1 || true

log "8/9 nginx"
# Lo mismo para HTTP y HTTPS: la web y el reenvío de /api y /uploads a la API.
mkdir -p /etc/nginx/snippets
cat > /etc/nginx/snippets/fitpulse-app.conf <<'NGINX'
root /var/www/fitpulse;
index index.html;
client_max_body_size 50m;

location /api/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;          # Smart TV usa eventos en vivo (SSE)
    proxy_read_timeout 1h;
}
location /uploads/ { proxy_pass http://127.0.0.1:3000; }

# Let's Encrypt comprueba el dominio con un archivo en esta ruta.
location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }

# El service worker y el manifiesto no se guardan en caché: así la PWA se actualiza.
location = /index.html { add_header Cache-Control "no-cache"; }
location = /ngsw-worker.js { add_header Cache-Control "no-cache"; }
location = /ngsw.json { add_header Cache-Control "no-cache"; }
location = /manifest.webmanifest { add_header Cache-Control "no-cache"; }
location / { try_files $uri $uri/ /index.html; }
NGINX

IP=$(curl -s -m 3 -H "X-aws-ec2-metadata-token: $(curl -s -m 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')" http://169.254.169.254/latest/meta-data/public-ipv4 || true)
[ -n "$DOMAIN" ] || { [ -n "$IP" ] && DOMAIN="${IP//./-}.sslip.io"; }
CERT_DIR="/etc/letsencrypt/live/${DOMAIN:-none}"
NGINX_VERSION=$(nginx -v 2>&1 | sed -n 's#.*nginx/\([0-9.]*\).*#\1#p')

write_nginx() {
  {
    echo "server {"
    echo "    listen 80 default_server;"
    echo "    listen [::]:80 default_server;"
    if [ -n "$DOMAIN" ]; then echo "    server_name $DOMAIN _;"; else echo "    server_name _;"; fi
    echo "    include snippets/fitpulse-app.conf;"
    echo "}"
    if [ -n "$DOMAIN" ] && [ -f "$CERT_DIR/fullchain.pem" ]; then
      echo "server {"
      # nginx 1.25.1+ usa la directiva "http2 on"; Ubuntu 24.04 trae 1.24.
      if [ "$(printf '%s\n' 1.25.1 "$NGINX_VERSION" | sort -V | head -n1)" = 1.25.1 ]; then
        echo "    listen 443 ssl;"
        echo "    listen [::]:443 ssl;"
        echo "    http2 on;"
      else
        echo "    listen 443 ssl http2;"
        echo "    listen [::]:443 ssl http2;"
      fi
      echo "    server_name $DOMAIN;"
      echo "    ssl_certificate $CERT_DIR/fullchain.pem;"
      echo "    ssl_certificate_key $CERT_DIR/privkey.pem;"
      echo "    ssl_protocols TLSv1.2 TLSv1.3;"
      echo "    include snippets/fitpulse-app.conf;"
      echo "}"
    fi
  } > /etc/nginx/sites-available/fitpulse
  ln -sf /etc/nginx/sites-available/fitpulse /etc/nginx/sites-enabled/fitpulse
  rm -f /etc/nginx/sites-enabled/default
  nginx -t && systemctl reload nginx
}
mkdir -p /var/www/letsencrypt
write_nginx

log "9/9 HTTPS (Let's Encrypt)"
# La app móvil y el reloj siguen usando http://IP; la web queda en http y https.
if [ "$HTTPS" = 1 ] && [ -n "$DOMAIN" ]; then
  if certbot certonly --webroot -w /var/www/letsencrypt -d "$DOMAIN" \
       --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring \
       --deploy-hook "systemctl reload nginx" </dev/null; then
    write_nginx
  else
    echo "No se obtuvo el certificado. Revisa que el grupo de seguridad permita HTTP (80) y HTTPS (443) desde Internet."
  fi
else
  echo "HTTPS desactivado (HTTPS=0 o sin dominio)."
fi

sleep 2
echo
curl -s http://127.0.0.1/api/health && echo
cat <<DONE

============================================================
 FitPulse quedó listo en AWS
   Web:    http://${IP:-IP-PUBLICA}/
   PWA:    $( [ -f "$CERT_DIR/fullchain.pem" ] && echo "https://$DOMAIN/  (instalable y con modo sin conexión)" || echo "sin HTTPS: revisa el paso 9/9" )
   API:    http://${IP:-IP-PUBLICA}/api/health
   Demo:   ana@correo.com / fitpulse123
   Admin:  admin@fitpulse.com / $ADMIN_PASSWORD
 (las contraseñas están en $SECRETS)
============================================================
DONE
