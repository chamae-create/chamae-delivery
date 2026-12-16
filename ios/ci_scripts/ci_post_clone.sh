#!/bin/sh
set -e

: "${CI_PRIMARY_REPOSITORY_PATH:?Xcode Cloud repository path is required}"

git clone --depth 1 --branch stable https://github.com/flutter/flutter.git "$HOME/flutter"
export PATH="$HOME/flutter/bin:$PATH"

cd "$CI_PRIMARY_REPOSITORY_PATH"
flutter precache --ios
flutter pub get

cd "$CI_PRIMARY_REPOSITORY_PATH/ios" && pod install
