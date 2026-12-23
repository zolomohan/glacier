# pgeon

An email app for the Mac with Claude at the centre, built with Tauri, React and TypeScript.

    yarn install
    yarn tauri dev      # run it
    yarn tauri build    # make pgeon.app

The app used to be called who-dis, then Glacier. The bundle identifier, the
Keychain services and the database file keep the first name, because saved mail
and sign-ins are found by it.

The app icon is `src-tauri/icons/pgeon.icon`, which opens in Icon Composer.
Building it needs Xcode 26 or later.

## The website

https://zolomohan.github.io/pgeon/ is built from `site/`. A push to main that
touches the site or the interface deploys it again, and takes its screenshots
again from the app's browser preview, in light and dark, on made-up mail.

    cd site
    npm install && npx playwright install chromium
    npm run build               # into site/dist
    npm run build -- --keep     # the same, with the last screenshots

The words are in `site/index.html`, the screenshots in `site/shots.mjs`.
