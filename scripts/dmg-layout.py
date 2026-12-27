"""Writes app/dmg-layout, the DMG window's layout: Plugboard on the left, Applications on the right. The file is what Finder
calls .DS_Store, made here once so that builds need no Finder. Only run it to change the layout:
  uv run --with ds_store scripts/dmg-layout.py"""
import os
from ds_store import DSStore

path = os.path.join(os.path.dirname(__file__), "..", "app", "dmg-layout")
if os.path.exists(path):
    os.remove(path)
with DSStore.open(path, "w+") as layout:
    layout["."]["bwsp"] = {"WindowBounds": "{{240, 240}, {600, 380}}", "ShowToolbar": False, "ShowStatusBar": False, "ShowPathbar": False, "ShowSidebar": False, "ShowTabView": False, "ContainerShowSidebar": False}
    # No background picture: Finder writes names in black or white after the system's look, and one picture can't suit both.
    layout["."]["icvp"] = {"viewOptionsVersion": 1, "backgroundType": 0, "arrangeBy": "none", "iconSize": 128.0, "textSize": 13.0, "gridSpacing": 100.0, "gridOffsetX": 0.0, "gridOffsetY": 0.0, "labelOnBottom": True, "showItemInfo": False, "showIconPreview": True, "scrollPositionX": 0.0, "scrollPositionY": 0.0}
    layout["."]["vSrn"] = ("long", 1)
    layout["Plugboard.app"]["Iloc"] = (160, 170)
    layout["Applications"]["Iloc"] = (440, 170)
