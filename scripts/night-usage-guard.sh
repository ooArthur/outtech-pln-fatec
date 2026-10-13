#!/usr/bin/env bash
# ============================================================================
# night-usage-guard.sh — Operador noturno app-night com guarda de uso (95%).
#
# O QUE FAZ
#   1. A cada 60s le ~/.headroom/subscription_state.json (o headroom faz poll
#      do uso da assinatura: janelas five_hour / seven_day / seven_day_sonnet).
#   2. Se QUALQUER janela atingir o limiar (default 95%), PAUSA e dorme exatamente
#      ate o resets_at da janela bloqueante + buffer. Depois retoma.
#   3. Enquanto liberado, executa UMA rodada do workflow app-night via
#      `headroom wrap claude` (mantem o poll de uso fresco) e por scriptPath
#      (evita o cache do nome do workflow, que reativa create_task).
#   4. Monitora o uso a cada 60s TAMBEM durante a rodada; se cruzar o limiar,
#      aborta a rodada (os cards ficam em "doing" e sao refeitos na proxima —
#      o Fetch do workflow recupera cards travados) e entra em cooldown.
#   5. Fallback reativo: se ainda assim a sessao morrer com "session limit",
#      le o gauge / a mensagem e espera ate o reset.
#   6. Encerra sozinho quando a fila de tasks agent-noturno esvazia.
#
# Restart-safe: cada rodada e atomica do ponto de vista do board.
# ============================================================================
set -uo pipefail

# ---- Config (sobrescrevivel por env) ---------------------------------------
REPO="${AQUA_REPO:-/Users/arthurrosa/Documents/GitHub/aihub}"
WF="$REPO/.claude/workflows/app-night.js"
STATE="$HOME/.headroom/subscription_state.json"
LOG="$REPO/docs/audit/night-usage-guard.log"
THRESH="${AQUA_THRESH:-95}"        # % de uso que dispara a pausa
POLL="${AQUA_POLL:-60}"            # intervalo do validador, em segundos
BUFFER="${AQUA_BUFFER:-120}"       # folga apos o reset, em segundos
MAX_HOURS="${AQUA_MAX_HOURS:-14}"  # teto de execucao total (noite)
HEADROOM="${AQUA_HEADROOM:-$HOME/.local/bin/headroom}"
NODE="${AQUA_NODE:-/usr/local/bin/node}"

export PATH="/Users/arthurrosa/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$(dirname "$LOG")"
log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# ---- Leitura do gauge de uso ------------------------------------------------
# Imprime JSON: {maxUtil, waitSecs, breached:[...], staleMin}
# waitSecs = maior tempo-ate-reset entre as janelas que estouraram o limiar
# (precisamos que TODAS as bloqueantes resetem). Calculado AO VIVO de resets_at.
read_gauge() {
  THRESH="$THRESH" STATE="$STATE" "$NODE" -e '
    const fs=require("fs");
    let d; try{ d=JSON.parse(fs.readFileSync(process.env.STATE,"utf8")) }
    catch(e){ console.log(JSON.stringify({err:e.message})); process.exit(0) }
    const L=d.latest||{}, now=Date.now(), T=+process.env.THRESH;
    const wins=["five_hour","seven_day","seven_day_sonnet"];
    let maxUtil=0, waitSecs=0, breached=[];
    for(const w of wins){
      const o=L[w]; if(!o) continue;
      const u=o.utilization_pct||0;
      const reset=o.resets_at?Date.parse(o.resets_at):0;
      const secs=reset?Math.max(0,Math.round((reset-now)/1000)):0;
      if(u>maxUtil) maxUtil=u;
      if(u>=T){ breached.push(w+"="+u+"%(reset~"+Math.round(secs/60)+"min)"); if(secs>waitSecs) waitSecs=secs; }
    }
    const staleMin=L.polled_at?Math.round((now-Date.parse(L.polled_at))/60000):-1;
    console.log(JSON.stringify({maxUtil,waitSecs,breached,staleMin}));
  ' 2>/dev/null || echo '{"err":"node"}'
}
gj() { echo "$1" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s)["'"$2"'"]??"")}catch(e){console.log("")}})'; }

# ---- Espera ate reset a partir de "resets 2am" (fallback reativo) -----------
secs_until_clock() {
  CLOCK="$1" "$NODE" -e '
    let raw=(process.env.CLOCK||"").toLowerCase().replace(/\s/g,"");
    let m=raw.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)$/);
    if(!m){ console.log(1200); process.exit(0) }      // fallback 20min
    let h=+m[1], min=+(m[2]||0), ap=m[3];
    if(ap==="pm"&&h!==12)h+=12; if(ap==="am"&&h===12)h=0;
    const now=new Date(); const t=new Date(now); t.setHours(h,min,0,0);
    if(t.getTime()<=now.getTime()) t.setDate(t.getDate()+1);
    console.log(Math.max(60, Math.round((t.getTime()-now.getTime())/1000)));
  ' 2>/dev/null || echo 1200
}

# ---- Mata a arvore de processos da rodada -----------------------------------
kill_tree() {
  local pid=$1 c
  for c in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$c"; done
  kill -TERM "$pid" 2>/dev/null
}

# ---- Prompt da rodada -------------------------------------------------------
# Forca scriptPath (sem name) e emite sentinelas legiveis por maquina.
PROMPT="Execute o workflow app-night UMA unica vez chamando a tool Workflow com o argumento scriptPath: \"$WF\". NAO use o argumento name (o cache do nome esta defasado e reativa create_task). Quando o workflow retornar, sua UNICA saida de texto deve ser: se o resultado tiver fetched igual a 0, escreva exatamente a linha AQUA_NIGHT_EMPTY; caso contrario escreva exatamente AQUA_NIGHT_RAN fetched=<n> processed=<m> approved=<k>. Nao escreva absolutamente mais nada."

run_round_bg() {  # $1 = arquivo de saida; seta RPID
  : > "$1"
  "$HEADROOM" wrap claude --memory -- \
      -p "$PROMPT" --dangerously-skip-permissions --output-format text \
      >>"$1" 2>&1 &
  RPID=$!
}

# ============================================================================
log "=== night-usage-guard iniciado — repo $REPO | limiar ${THRESH}% | poll ${POLL}s ==="
START=$(date +%s)
OUT="$(mktemp -t app-night-round.XXXXXX)"
trap 'kill_tree "${RPID:-0}" 2>/dev/null; rm -f "$OUT"; log "=== guard finalizado ==="' EXIT

while :; do
  # teto de execucao
  if [ $(( $(date +%s) - START )) -gt $(( MAX_HOURS*3600 )) ]; then
    log "teto de ${MAX_HOURS}h atingido — encerrando."; break
  fi

  # --- gauge antes de comecar a rodada ---
  G="$(read_gauge)"
  ERR="$(gj "$G" err)"; MAXU="$(gj "$G" maxUtil)"; WAIT="$(gj "$G" waitSecs)"; STALE="$(gj "$G" staleMin)"
  if [ -n "$ERR" ]; then
    log "gauge indisponivel ($ERR) — seguindo (fallback reativo cobre o limite)."
  elif [ "${MAXU:-0}" -ge "$THRESH" ] 2>/dev/null; then
    SLEEP=$(( ${WAIT:-1200} + BUFFER )); [ "$SLEEP" -lt 60 ] && SLEEP=1200
    log "USO ${MAXU}% >= ${THRESH}% (gauge ${STALE}min atras) — PAUSANDO ${SLEEP}s ($((SLEEP/60))min) ate reset: $(gj "$G" breached)"
    sleep "$SLEEP"; continue
  else
    log "uso ${MAXU}% < ${THRESH}% — liberado. Lancando rodada app-night."
  fi

  # --- lanca rodada em background e monitora a cada POLL ---
  run_round_bg "$OUT"
  ABORTED=0
  while kill -0 "$RPID" 2>/dev/null; do
    sleep "$POLL"
    kill -0 "$RPID" 2>/dev/null || break
    G="$(read_gauge)"; MAXU="$(gj "$G" maxUtil)"; WAIT="$(gj "$G" waitSecs)"
    if [ "${MAXU:-0}" -ge "$THRESH" ] 2>/dev/null; then
      SLEEP=$(( ${WAIT:-1200} + BUFFER )); [ "$SLEEP" -lt 60 ] && SLEEP=1200
      log "USO ${MAXU}% cruzou ${THRESH}% DURANTE a rodada — abortando (cards voltam p/ refazer) e pausando ${SLEEP}s: $(gj "$G" breached)"
      kill_tree "$RPID"; wait "$RPID" 2>/dev/null; ABORTED=1
      sleep "$SLEEP"; break
    fi
  done
  [ "$ABORTED" = 1 ] && continue
  wait "$RPID" 2>/dev/null

  # --- avalia o resultado da rodada ---
  if grep -qi "session limit\|usage limit\|rate.limit" "$OUT"; then
    CLK="$(grep -io "resets [0-9:apm]*" "$OUT" | head -1 | sed 's/resets //I')"
    SLEEP=$(( $(secs_until_clock "$CLK") + BUFFER ))
    log "LIMITE reativo detectado (msg: resets '$CLK') — pausando ${SLEEP}s ($((SLEEP/60))min)."
    sleep "$SLEEP"; continue
  fi
  if grep -q "AQUA_NIGHT_EMPTY" "$OUT"; then
    log "fila vazia (nenhuma task agent-noturno) — concluido."; break
  fi
  RES="$(grep -o "AQUA_NIGHT_RAN.*" "$OUT" | head -1)"
  log "rodada concluida: ${RES:-<sem sentinela; ver $OUT>}. Checando se ha mais cards."
  sleep 20
done
