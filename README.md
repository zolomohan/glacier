# pgeon

An email app for the Mac with Claude at the centre, built with Tauri, React and TypeScript.

    yarn install
    yarn tauri dev      # run it
    yarn tauri build    # make pgeon.app

The app used to be called who-dis, then Glacier. The bundle identifier, the
Keychain services and the database file keep the first name, because saved mail
and sign-ins are found by it.

The app icon is `src-tauri/icons/pgeon.icon`, which opens in Icon Composer.
Building it needs Xcode 26 or later. If the build stops at "failed to run actool",
run it as `yarn tauri build < /dev/null`.
