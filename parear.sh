#!/bin/bash
# Conecta o atendente no WhatsApp (codigo de 8 letras) e liga o servico
APP=/opt/casa-eusebio-atendente
cd "$APP"
if ! grep -q '^ANTHROPIC_API_KEY=sk-' .env; then echo "ERRO: falta a chave do Claude. Faca o passo da chave antes."; exit 1; fi
systemctl stop casa-eusebio-atendente 2>/dev/null
set -a; . ./.env; set +a
"$APP/node/bin/node" bot.js --parear 5585999119629 || { echo "Nao conectou. Mande print para o Claude."; exit 1; }
systemctl enable --now casa-eusebio-atendente >/dev/null 2>&1
sleep 5
echo ""
echo "=========================================="
echo " ATENDENTE: $(systemctl is-active casa-eusebio-atendente)"
echo "=========================================="
