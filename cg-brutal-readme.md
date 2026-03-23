# CodinGame Winter Challenge 2026 SnakeByte CLI runner

This is a referee for CodinGame's Winter Challenge 2026 with command line interface adapted for usage with [cg-brutaltester](https://github.com/dreignier/cg-brutaltester)

https://www.codingame.com/contests/winter-challenge-2026-exotec

## Build

- install Java 17 and Maven
- run in command line `mvn package` in the root dir where pom.xml file is

The compiled jar file is in `./target/winter-challenge-2025-snakebird-1.0-SNAPSHOT.jar`

## Run

Build cg-brutaltester as described in its readme-file ([cg-brutaltester](https://github.com/dreignier/cg-brutaltester))

Copy both referee and cg-brutaltester JAR files, i.e. `winter-challenge-2025-snakebird-1.0-SNAPSHOT.jar` and `cg-brutaltester-1.0.0-SNAPSHOT.jar` to the same directory to make handling paths easier.

This is a sample command that works; you can change options as described in the BrutalTester readme-file.

```
java -jar cg-brutaltester-1.0.0.jar \
    -r "java --add-opens java.base/java.lang=ALL-UNNAMED -jar -Dleague.level=1 winter-challenge-2025-snakebird-1.0-SNAPSHOT.jar" \
    -p1 "node -r ../bot/dist/polyfill.js ../bot/dist/bot6.js" \
    -p2 "node -r ../bot/dist/polyfill.js ../bot/dist/bot5.js" \
    -s     \
    -t 5   \
    -n 10  
```

### Run a single game with a specific seed

```
java -jar cg-brutaltester-1.0.0.jar \
    -r "java --add-opens java.base/java.lang=ALL-UNNAMED -Dleague.level=1 -jar winter-challenge-2025-snakebird-1.0-SNAPSHOT.jar -seed -4493143960607027666" \
    -p1 "node -r ../bot/dist/polyfill.js ../bot/dist/bot6.js" \
    -p2 "node -r ../bot/dist/polyfill.js ../bot/dist/bot5.js" \
    -s     \
    -t 5   \
    -n 5   \
```

Option `-Dleague.level=5` above defines League-5 that is valid for Bronze and higher leagues.

---