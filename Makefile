.PHONY: help check-dev-deps install reinstall clean lint format build package dev

PLUGIN_NAME := winget

DIST_DIR := dist
SRC_DIR := src
ESLINT := pnpm exec eslint
PRETTIER := pnpm exec prettier
NCC := pnpm exec ncc
BABEL := pnpm exec babel
NODEMON := pnpm exec nodemon
POWERSHELL := powershell -NoProfile -ExecutionPolicy Bypass -Command

help:
	@echo "Available commands:"
	@echo "  make install  - Install project dependencies"
	@echo "  make reinstall - Reinstall project dependencies from scratch"
	@echo "  make clean    - Clean build directory"
	@echo "  make build    - Build project"
	@echo "  make lint     - Run linter"
	@echo "  make format   - Format code"
	@echo "  make package  - Build and package plugin"

check-dev-deps:
	@node -e "for (const name of ['eslint', 'prettier', '@vercel/ncc', '@babel/cli', 'nodemon']) require.resolve(name)"

install:
	pnpm install

reinstall:
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "foreach ($$path in @('$(DIST_DIR)', 'node_modules')) { if (Test-Path $$path) { Remove-Item -Recurse -Force $$path } }"
else
	rm -rf $(DIST_DIR) ./node_modules
endif
	pnpm install

clean:
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force '$(DIST_DIR)' }"
else
	rm -rf $(DIST_DIR)
endif

dev: check-dev-deps
	$(NODEMON) --watch $(SRC_DIR) --watch images --watch plugin.json --ext json,ts,js,mjs,png --exec "$(MAKE) build"

lint: check-dev-deps
	$(ESLINT) $(SRC_DIR)

format: check-dev-deps
	$(PRETTIER) --write "$(SRC_DIR)/**/*" "**/*.json" README.md

build: check-dev-deps lint
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force '$(DIST_DIR)' }"
else
	rm -rf $(DIST_DIR)
endif
	$(NCC) build $(SRC_DIR)/index.ts -o $(DIST_DIR) --no-cache
	$(BABEL) $(DIST_DIR) --out-dir $(DIST_DIR)
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "Copy-Item 'images' -Destination '$(DIST_DIR)' -Recurse"
	$(POWERSHELL) "Copy-Item 'plugin.json' -Destination '$(DIST_DIR)'"
else
	cp -r images $(DIST_DIR)
	cp plugin.json $(DIST_DIR)
endif

package: build
ifeq ($(OS),Windows_NT)
	$(POWERSHELL) "if (Test-Path 'wox.plugin.$(PLUGIN_NAME).zip') { Remove-Item -Force 'wox.plugin.$(PLUGIN_NAME).zip' }; if (Test-Path 'wox.plugin.$(PLUGIN_NAME).wox') { Remove-Item -Force 'wox.plugin.$(PLUGIN_NAME).wox' }; Compress-Archive -Path '$(DIST_DIR)\\*' -DestinationPath 'wox.plugin.$(PLUGIN_NAME).zip'; Move-Item 'wox.plugin.$(PLUGIN_NAME).zip' 'wox.plugin.$(PLUGIN_NAME).wox'"
	$(POWERSHELL) "if (Test-Path '$(DIST_DIR)') { Remove-Item -Recurse -Force '$(DIST_DIR)' }"
else
	cd $(DIST_DIR) && zip -r ../wox.plugin.$(PLUGIN_NAME).wox .
	rm -rf $(DIST_DIR)
endif
