#!/bin/bash
# Conecta o atendente no WhatsApp (codigo de 8 letras) e liga o servico
# Uso: parear.sh            -> tenta o numero no formato do WhatsApp (sem o 9 extra)
#      parear.sh com9       -> tenta com o 9
APP=/opt/casa-eusebio-atendente
cd "$APP"
if ! grep -q '^ANTHROPIC_API_KEY=sk-' .env; then echo "ERRO: falta a chave do Claude. Faca o passo da chave antes."; exit 1; fi
NUM=qr
[ -n "$1" ] && NUM=$1
systemctl stop casa-eusebio-atendente 2>/dev/null
rm -rf "$APP/dados/sessao"
set -a; . ./.env; set +a
PATH="$APP/node/bin:$PATH" npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1
"$APP/node/bin/node" bot.js --parear $NUM || { echo "Nao conectou. Mande print para o Claude."; exit 1; }
systemctl enable --now casa-eusebio-atendente >/dev/null 2>&1
sleep 5
echo ""
echo "=========================================="
echo " ATENDENTE: $(systemctl is-active casa-eusebio-atendente)"
echo "=========================================="
