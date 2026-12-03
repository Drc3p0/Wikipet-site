# WikiPet site

The web side of WikiPet, a pocket reading pet by SporkLogic: flash the firmware, load article packs over USB, try the emulator, read the assembly guide.

* `index.html`: flash and pack loader (Chrome or Edge on a computer; USB needs HTTPS, which GitHub Pages provides)
* `emulator/`: the pet in the browser, same rules and art as the device
* `guide/`: assembly and instruction guide
* `credits/`: who made the art, words and tools WikiPet is built from
* `packs/`: article packs (`.wpk`), text from Simple English and English Wikipedia, CC BY-SA 4.0
* `firmware/`: ready-to-flash images for the XIAO ESP32C3, S3 and C6

This folder is generated from the WikiPet project repository by `tools/build_site.py`; edit there, not here. Pixel art: Pocket Witch by Faultbox and Icons Essential by Crusenho, CC BY 4.0, modified. Font: VT323 (OFL). ESP Web Tools (Apache 2.0).
