#!/bin/bash
A=/opt/casa-eusebio-atendente
echo "===== SERVICO: $(systemctl is-active casa-eusebio-atendente) ====="
echo "===== O QUE ELA FEZ ====="
grep -E "retorno|reconhecida|novo cliente|respondi|ERRO|não é sobre|limite|Renata assumiu|anúncio, título" $A/dados/atendente.log | tail -n 15 | cut -c1-150
