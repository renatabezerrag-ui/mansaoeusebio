#!/bin/bash
cd /opt/casa-eusebio-atendente && ./node/bin/node -e '
const h=JSON.parse(require("fs").readFileSync("dados/historico-bruto.json","utf8"));
const t={};let c=0,m=0;
for(const [j,l] of Object.entries(h)){c++;for(const x of l){m++;if(x.ad)t[x.ad]=(t[x.ad]||0)+1;}}
console.log("conversas:",c,"mensagens:",m);
console.log("== TITULOS DE ANUNCIO ==");for(const [k,v] of Object.entries(t).sort((a,b)=>b[1]-a[1]).slice(0,15))console.log(v,"x",k.slice(0,80));
console.log("== PRIMEIRAS MSGS QUE FALAM DA CASA ==");let n=0;
for(const [j,l] of Object.entries(h)){const p=l.filter(x=>!x.fromMe).sort((a,b)=>a.ts-b.ts)[0];if(p&&/mans|eus[eé]bio|aluguel|alugar|di[aá]ria|evento|casa/i.test(p.texto)&&n<15){n++;console.log("-",p.texto.slice(0,90).replace(/\n/g," "));}}
'
echo "== LOG =="; tail -n 15 dados/atendente.log | cut -c1-140
