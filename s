#!/bin/bash
A=/opt/casa-eusebio-atendente
echo "===== SERVICO: $(systemctl is-active casa-eusebio-atendente) ====="
echo "===== MENSAGENS QUE CHEGARAM ====="
grep -c "DIAG chegou" $A/dados/atendente.log
grep "DIAG chegou" $A/dados/atendente.log | tail -n 5 | cut -c1-160
echo "===== ERROS INTERNOS DO WHATSAPP ====="
tail -n 12 $A/dados/baileys.log 2>/dev/null | sed 's/"time":[0-9]*,//; s/"pid":[0-9]*,"hostname":"[^"]*",//' | cut -c1-200
