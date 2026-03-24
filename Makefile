SHELL := /bin/bash

UV ?= uv
BACKEND_HOST ?= 0.0.0.0
BACKEND_PORT ?= 8000
FRONTEND_HOST ?= 127.0.0.1
FRONTEND_PORT ?= 3000
BACKEND_DIR := backend

.PHONY: help install backend frontend run stop restart check

help:
	@echo "Targets:"
	@echo "  make install   Sync Python dependencies with uv"
	@echo "  make backend   Run FastAPI backend on $(BACKEND_HOST):$(BACKEND_PORT)"
	@echo "  make frontend  Run static frontend on http://$(FRONTEND_HOST):$(FRONTEND_PORT)"
	@echo "  make run       Run backend and frontend together"
	@echo "  make stop      Stop local backend/frontend processes on project ports"
	@echo "  make restart   Stop then run the project"
	@echo "  make check     Verify local run prerequisites"

install:
	cd $(BACKEND_DIR) && $(UV) sync

check:
	@command -v "$(UV)" >/dev/null 2>&1 || (echo "Missing uv"; exit 1)
	@test -f "$(BACKEND_DIR)/pyproject.toml" || (echo "Missing $(BACKEND_DIR)/pyproject.toml"; exit 1)
	@test -f "frontend/index.html" || (echo "Missing frontend/index.html"; exit 1)
	@echo "uv: $$($(UV) --version)"
	@echo "Backend: http://127.0.0.1:$(BACKEND_PORT)/health"
	@echo "Frontend: http://$(FRONTEND_HOST):$(FRONTEND_PORT)"
	@echo "Note: backend expects NVIDIA_API_KEY in the environment or a .env file."

backend: check
	cd $(BACKEND_DIR) && $(UV) run uvicorn main:app --host $(BACKEND_HOST) --port $(BACKEND_PORT)

frontend: check
	python3 -m http.server $(FRONTEND_PORT) --bind $(FRONTEND_HOST) --directory frontend

run: check
	@set -m; \
	trap 'kill 0' INT TERM EXIT; \
	$(MAKE) backend & \
	$(MAKE) frontend & \
	wait

stop:
	@pids="$$(lsof -ti tcp:$(BACKEND_PORT) -sTCP:LISTEN 2>/dev/null)"; \
	if [ -n "$$pids" ]; then kill $$pids; fi
	@pids="$$(lsof -ti tcp:$(FRONTEND_PORT) -sTCP:LISTEN 2>/dev/null)"; \
	if [ -n "$$pids" ]; then kill $$pids; fi

restart: stop run
