UUID := netmeter@gnome-extensions.local
DIST := dist
BUILD := build
ZIP := $(DIST)/$(UUID).shell-extension.zip
XDG_DATA_HOME ?= $(HOME)/.local/share
DEST ?= $(XDG_DATA_HOME)/gnome-shell/extensions/$(UUID)

.PHONY: all pack install enable uninstall test clean

all: pack

pack:
	rm -rf $(BUILD) $(ZIP)
	mkdir -p $(BUILD) $(DIST)
	cp metadata.json extension.js prefs.js stylesheet.css LICENSE README.md $(BUILD)/
	cp -r lib schemas icons $(BUILD)/
	glib-compile-schemas $(BUILD)/schemas
	cd $(BUILD) && zip -qr ../$(ZIP) .
	@echo "Built $(ZIP)"

install: pack
	rm -rf "$(DEST)"
	mkdir -p "$(DEST)"
	cd $(BUILD) && cp -r . "$(DEST)/"
	-gnome-extensions enable $(UUID)
	@echo "Installed to $(DEST)"
	@echo "On Wayland, log out and back in. On X11, press Alt+F2, type r, press Enter."

enable:
	gnome-extensions enable $(UUID)

uninstall:
	-gnome-extensions disable $(UUID)
	-gnome-extensions uninstall $(UUID)
	rm -rf "$(DEST)"

test:
	gjs -m tests/run-tests.js

clean:
	rm -rf $(BUILD) $(DIST)
