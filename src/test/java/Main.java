import com.codingame.gameengine.runner.MultiplayerGameRunner;

public class Main {
    public static void main(String[] args) {

        MultiplayerGameRunner gameRunner = new MultiplayerGameRunner();

        // Set seed here (leave commented for random)
        // gameRunner.setSeed(-1566415677164768800L);
        gameRunner.setSeed(2380756296015996292L);

        // Select agents here
        // Run `cd bot && npm install && npm run build` before starting
        gameRunner.addAgent("node -r ./bot/dist/polyfill.js ./bot/dist/bot2.js", "My Bot");
        gameRunner.addAgent("python config/Boss.py", "Boss");

        gameRunner.start(8888);
    }
}