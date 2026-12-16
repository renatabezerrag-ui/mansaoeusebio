#!/bin/bash
A=/opt/casa-eusebio-atendente
echo "===== SERVICO: $(systemctl is-active casa-eusebio-atendente) ====="
grep -q '^ANTHROPIC_API_KEY=sk-' $A/.env && echo "chave: OK" || echo "chave: FALTANDO"
ls $A/dados/sessao/creds.json >/dev/null 2>&1 && echo "sessao WhatsApp: existe" || echo "sessao WhatsApp: NAO EXISTE"
echo "===== ULTIMAS LINHAS ====="
tail -n 40 $A/dados/atendente.log 2>/dev/null | cut -c1-150
