#!/bin/bash
E=/opt/casa-eusebio-atendente/.env
echo "Cole a chave da Anthropic (comeca com sk-ant-) e aperte Enter."
echo "Ela NAO aparece na tela, e normal."
read -rsp "Chave: " K </dev/tty; echo
K=$(printf '%s' "$K" | sed 's/\x1b\[20[01]~//g' | tr -cd 'A-Za-z0-9_-')
case "$K" in sk-ant-*) ;; *) echo "ERRO: essa chave nao comeca com sk-ant- (talvez seja a da OpenAI). Nada foi mudado."; exit 1;; esac
R=$(curl -s -o /dev/null -w '%{http_code}' https://api.anthropic.com/v1/models -H "x-api-key: $K" -H "anthropic-version: 2023-06-01")
if [ "$R" != "200" ]; then echo "ERRO: a Anthropic recusou essa chave (codigo $R). Confira se copiou inteira ou crie outra. Nada foi mudado."; exit 1; fi
sed -i '/^ANTHROPIC_API_KEY=/d' $E && echo "ANTHROPIC_API_KEY=$K" >> $E && chmod 600 $E
systemctl restart casa-eusebio-atendente && sleep 5
echo "CHAVE OK E TROCADA. ATENDENTE: $(systemctl is-active casa-eusebio-atendente)"
