#!/bin/bash
# ═══════════════════════════════════════════════════════════════
# WhisperLive — One-click startup script
# Starts both the WhisperLive transcription server and the web UI
# ═══════════════════════════════════════════════════════════════

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WEB_UI_DIR="$SCRIPT_DIR/web-ui"
CONDA_ENV_NAME="whisper-live"

# ── Config (override with env vars) ──
SERVER_PORT="${SERVER_PORT:-9090}"
SERVER_BACKEND="${SERVER_BACKEND:-faster_whisper}"
UI_PORT="${UI_PORT:-5173}"

# ── Colors ──
RED='\033[0;31m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo -e "${CYAN}═══════════════════════════════════════════════${NC}"
echo -e "${CYAN}  🎙️  WhisperLive — Real-Time Transcription   ${NC}"
echo -e "${CYAN}═══════════════════════════════════════════════${NC}"
echo ""

# ── Cleanup on exit ──
cleanup() {
  echo ""
  echo -e "${YELLOW}Shutting down...${NC}"
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null
    echo -e "  ${RED}●${NC} Server stopped"
  fi
  if [ -n "$UI_PID" ] && kill -0 "$UI_PID" 2>/dev/null; then
    kill "$UI_PID" 2>/dev/null
    echo -e "  ${RED}●${NC} Web UI stopped"
  fi
  echo -e "${GREEN}Done.${NC}"
  exit 0
}
trap cleanup SIGINT SIGTERM

# ── Step 1: Set up Python environment ──
# Source conda so we can activate envs in this script
CONDA_BASE="$(conda info --base 2>/dev/null || echo "$HOME/miniconda3")"
source "$CONDA_BASE/etc/profile.d/conda.sh" 2>/dev/null || true

if conda env list 2>/dev/null | grep -q "^${CONDA_ENV_NAME} "; then
  echo -e "${GREEN}✓ Conda env '${CONDA_ENV_NAME}' found${NC}"
else
  echo -e "${YELLOW}📦 Creating conda env '${CONDA_ENV_NAME}' (Python 3.10)...${NC}"
  conda create -n "$CONDA_ENV_NAME" python=3.10 -y -q
  echo -e "${GREEN}   ✓ Created${NC}"
fi

conda activate "$CONDA_ENV_NAME"

# Check if key deps are installed
if ! python -c "import torch" 2>/dev/null || ! python -c "import faster_whisper" 2>/dev/null; then
  echo -e "${YELLOW}📦 Installing server dependencies...${NC}"
  pip install -q torch --index-url https://download.pytorch.org/whl/cpu
  pip install -q -r "$SCRIPT_DIR/requirements/server.txt"
  echo -e "${GREEN}   ✓ Server dependencies installed${NC}"
fi
echo -e "${GREEN}✓ Python env ready ($(python --version))${NC}"
echo ""

# ── Step 2: Install web UI dependencies if needed ──
if [ ! -d "$WEB_UI_DIR/node_modules" ]; then
  echo -e "${YELLOW}📦 Installing web UI dependencies...${NC}"
  (cd "$WEB_UI_DIR" && npm install --silent)
  echo -e "${GREEN}   ✓ Dependencies installed${NC}"
  echo ""
fi

# ── Step 3: Start WhisperLive server ──
echo -e "${CYAN}🔧 Starting WhisperLive server (port $SERVER_PORT, backend: $SERVER_BACKEND)...${NC}"
python "$SCRIPT_DIR/run_server.py" \
  --port "$SERVER_PORT" \
  --backend "$SERVER_BACKEND" \
  2>&1 | sed 's/^/  [server] /' &
SERVER_PID=$!
echo -e "${GREEN}   ✓ Server PID: $SERVER_PID${NC}"
echo ""

# ── Step 4: Wait for server to be ready ──
echo -e "${CYAN}⏳ Waiting for server to be ready...${NC}"
for i in $(seq 1 60); do
  if lsof -i :"$SERVER_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo -e "${GREEN}   ✓ Server is listening on port $SERVER_PORT${NC}"
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo -e "${RED}   ✗ Server process died. Check logs above.${NC}"
    exit 1
  fi
  if [ "$i" -eq 60 ]; then
    echo -e "${RED}   ✗ Timeout waiting for server. It may still be loading the model.${NC}"
    echo -e "${YELLOW}     The web UI will start anyway — server will connect when ready.${NC}"
  fi
  sleep 2
done
echo ""

# ── Step 5: Start Web UI ──
echo -e "${CYAN}🌐 Starting Web UI (port $UI_PORT)...${NC}"
(cd "$WEB_UI_DIR" && npx vite --port "$UI_PORT" --open) 2>&1 | sed 's/^/  [web-ui] /' &
UI_PID=$!
echo -e "${GREEN}   ✓ Web UI PID: $UI_PID${NC}"
echo ""

# ── Ready ──
echo -e "${GREEN}═══════════════════════════════════════════════${NC}"
echo -e "${GREEN}  ✅  Everything is running!${NC}"
echo -e "${GREEN}═══════════════════════════════════════════════${NC}"
echo ""
echo -e "  🌐 Web UI:  ${CYAN}http://localhost:$UI_PORT${NC}"
echo -e "  🔧 Server:  ${CYAN}ws://localhost:$SERVER_PORT${NC}"
echo ""
echo -e "  Press ${YELLOW}Ctrl+C${NC} to stop everything"
echo ""

# ── Wait for processes ──
wait
