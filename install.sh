#!/bin/bash
# Instalador do Atendente da Casa Eusébio (não mexe no Caddy, nem em /opt/adesao, nem em outros serviços)
set -e
APP=/opt/casa-eusebio-atendente
RAW=https://raw.githubusercontent.com/renatabezerrag-ui/mansaoeusebio/atendente
mkdir -p "$APP"
cd "$APP"
echo "== 1/4 Baixando o atendente"
for f in bot.js regras.txt package.json parear.sh; do curl -fsSL "$RAW/$f" -o "$f"; done
chmod +x parear.sh
echo "== 2/4 Node.js proprio do atendente (nao mexe no Node do sistema)"
if [ ! -x "$APP/node/bin/node" ]; then
  ARQ=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep 'linux-x64.tar.xz' | awk '{print $2}')
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$ARQ" -o /tmp/node.tar.xz
  mkdir -p node && tar -xJf /tmp/node.tar.xz -C node --strip-components=1 && rm /tmp/node.tar.xz
fi
echo "== 3/4 Instalando dependencias"
PATH="$APP/node/bin:$PATH" npm install --omit=dev --no-audit --no-fund --loglevel=error
echo "== 4/4 Configuracao"
PORTA=$(cat /opt/mansao-admin/porta 2>/dev/null || echo 8787)
touch .env && chmod 600 .env
grep -q '^AGENDA_URL=' .env || echo "AGENDA_URL=http://127.0.0.1:$PORTA/api/datas" >> .env
cat > /etc/systemd/system/casa-eusebio-atendente.service <<UNIT
[Unit]
Description=Atendente WhatsApp Casa Eusebio
After=network-online.target
[Service]
WorkingDirectory=$APP
EnvironmentFile=$APP/.env
ExecStart=$APP/node/bin/node $APP/bot.js
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
echo ""
echo "=========================================="
echo " ATENDENTE INSTALADO (ainda desligado)"
echo " Proximo passo: colocar a chave do Claude"
echo "=========================================="
