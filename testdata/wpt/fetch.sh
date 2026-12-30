#!/bin/sh
# Fetches the parts of Web Platform Tests that wpt_test.go runs, at a fixed commit.
set -eu
commit=8e98dd38bf7b3eae89f412659e33e1df361820d1
cd "$(dirname "$0")"
if [ ! -d suite/.git ]; then
	git init -q suite
	git -C suite remote add origin https://github.com/web-platform-tests/wpt.git
fi
git -C suite sparse-checkout set resources common dom webstorage xhr domparsing url custom-elements \
	html/dom html/webappapis html/browsers/history html/semantics/scripting-1 html/semantics/forms html/interaction/focus uievents
git -C suite fetch -q --depth 1 --filter=blob:none origin "$commit"
git -C suite checkout -q --detach "$commit"
