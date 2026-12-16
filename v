#!/bin/bash
A=/opt/casa-eusebio-atendente; cd $A
cp package.json package.json.bak 2>/dev/null
sed -i 's#"baileys": "[^"]*"#"baileys": "7.2.3"#' package.json
echo "Atualizando a peca do WhatsApp (1 minuto)..."
PATH="$A/node/bin:$PATH" npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1
systemctl restart casa-eusebio-atendente
sleep 40
echo "ATENDENTE: $(systemctl is-active casa-eusebio-atendente)"
tail -n 6 dados/atendente.log | cut -c1-140
