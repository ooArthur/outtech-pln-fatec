#!/usr/bin/env bash
#
# Baixa do Google Fonts os arquivos .woff2 das fontes da marca AIHub e os
# grava em client/public/fonts/ (e, opcionalmente, no painel admin).
#
# Por que self-hosting: o AiHub roda em redes corporativas com egress filtrado
# e em Docker on-prem. Carregando do CDN, um
# fonts.googleapis.com inalcancavel derruba a interface no fallback Inter sem
# nenhum erro visivel — ou seja, fora do padrao de marca em silencio.
#
# As tres familias sao SIL Open Font License 1.1, que permite redistribuicao
# desde que o aviso de copyright e a licenca acompanhem cada copia: o script
# grava tambem o OFL-<familia>.txt de cada uma ao lado dos .woff2.
#
# Uso:
#   scripts/fetch-brand-fonts.sh                      # so o client
#   scripts/fetch-brand-fonts.sh ../<repo-do-painel>/public/fonts
#
# Depois de rodar, confira se as declaracoes @font-face em client/src/style.css
# cobrem os arquivos gerados (os nomes seguem <slug>-<subset>-<peso>-<estilo>).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESTS=("$REPO_ROOT/client/public/fonts")
[ $# -gt 0 ] && DESTS+=("$@")

UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

# Titillium Web carrega os seis pesos do manual de marca (200/300/400/600/700/900)
# mais os italicos usados em corpo de texto.
#
# Outfit precisa da sintaxe de FAIXA (`wght@300..900`), nao de uma lista de pesos:
# so a faixa faz o Google servir o arquivo variavel (`font-weight: 300 900`). Pedir
# `wght@400` — ou mesmo `wght@300;400;700` — devolve instancias estaticas, e o
# peso 900 (font-black, usado na tela de login) cairia em bold sintetico.
# 4o campo: pasta da familia no repositorio publico google/fonts, de onde vem o
# OFL.txt com o aviso de copyright daquela familia.
SPECS=(
  "titillium-web|family=Titillium+Web:ital,wght@0,200;0,300;0,400;0,600;0,700;0,900;1,400;1,700|static|titilliumweb"
  "outfit|family=Outfit:wght@300..900|variable|outfit"
  "space-mono|family=Space+Mono:wght@400;700|static|spacemono"
)

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

for spec in "${SPECS[@]}"; do
  IFS='|' read -r slug query kind ofl_dir <<<"$spec"
  curl -fsS "https://raw.githubusercontent.com/google/fonts/main/ofl/${ofl_dir}/OFL.txt" \
    > "$TMP/OFL-$slug.txt"
  curl -fsS -H "User-Agent: $UA" "https://fonts.googleapis.com/css2?${query}&display=swap" \
    > "$TMP/$slug.css"

  # O python so traduz o CSS em pares "<url> <nome-do-arquivo>"; o download em si
  # fica no curl, que ja usa o keychain do sistema para validar o certificado.
  python3 - "$slug" "$kind" "$TMP/$slug.css" <<'PY' > "$TMP/$slug.urls"
import re, sys

slug, kind, css_path = sys.argv[1:4]
css = open(css_path, encoding='utf-8').read()

# O CSS do Google vem como: /* <subset> */ seguido de um @font-face.
# Guardamos apenas latin e latin-ext — os demais subsets (cyrillic, vietnamese)
# nao sao usados pela interface em pt-BR e so aumentariam o bundle.
blocks = re.split(r'/\*\s*([\w-]+)\s*\*/', css)[1:]
for subset, body in zip(blocks[::2], blocks[1::2]):
    if subset not in ('latin', 'latin-ext'):
        continue
    url = re.search(r'src:\s*url\((https://[^)]+\.woff2)\)', body)
    if not url:
        continue
    if kind == 'variable':
        name = f'{slug}-{subset}-variable.woff2'
    else:
        weight = re.search(r'font-weight:\s*(\d+)', body).group(1)
        style = re.search(r'font-style:\s*(\w+)', body).group(1)
        name = f'{slug}-{subset}-{weight}-{style}.woff2'
    print(url.group(1), name)
PY

  while read -r url name; do
    [ -z "$url" ] && continue
    curl -fsS -o "$TMP/$name" "$url"
  done < "$TMP/$slug.urls"
  echo "$slug: $(wc -l < "$TMP/$slug.urls" | tr -d ' ') arquivos" >&2
done

for dest in "${DESTS[@]}"; do
  mkdir -p "$dest"
  cp "$TMP"/*.woff2 "$dest/"
  cp "$TMP"/OFL-*.txt "$dest/"
  echo "-> $dest ($(ls "$dest"/*.woff2 | wc -l | tr -d ' ') arquivos .woff2)"
done
