import com.codingame.gameengine.runner.MultiplayerGameRunner;

public class Main {
    public static void main(String[] args) {

        MultiplayerGameRunner gameRunner = new MultiplayerGameRunner();

        // Set seed here (leave commented for random)
        // gameRunner.setSeed(-1566415677164768800L);
        // gameRunner.setSeed(-4493143960607027666L);

        // Select agents here
        // Run `cd bot && npm install && npm run build` before starting
        // gameRunner.addAgent("node -r ./bot/dist/polyfill.js ./bot/dist/bot6.js", "My Bot");
        // gameRunner.addAgent("node -r ./bot/dist/polyfill.js ./bot/dist/bot5.js", "Boss");
        // Compile C# bot: /c/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe -out:csharpbot.exe csharpbot.cs
        gameRunner.addAgent("./csharpbot.exe", "C# Bot");
        gameRunner.addAgent("node -r ./bot/dist/polyfill.js ./bot/dist/bot6.js", "My Bot");

        // gameRunner.addAgent("node -r ./bot/dist/polyfill.js ./bot/dist/bot5.js", "Boss");

        gameRunner.start(8888);
    }
}