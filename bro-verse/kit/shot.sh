#!/bin/sh
# Screenshot the lineup page headlessly: shot.sh out.png "clip=Idle&only=bro" [WxH]
# Needs a server on :4121 serving bro-verse/ (npx http-server bro-verse -p 4121 -c-1).
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --use-angle=swiftshader \
  --enable-unsafe-swiftshader --hide-scrollbars --window-size=${3:-1400,700} --virtual-time-budget=12000 \
  --screenshot="$1" "http://localhost:4121/web/lineup.html?$2" >/dev/null 2>&1
