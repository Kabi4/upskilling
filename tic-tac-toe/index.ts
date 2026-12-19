type GameStatus = "IN_PROGRESS" | "WIN" | "DRAW";

interface MoveResult {
    status: GameStatus;
    player: string;
    winner: string|null;
};

class TicTacToe {
    private size : number;
    private currTurn: number = 0;
    private cells: (string|null)[][] = [];
    private players: string[];
    private currStatus: GameStatus = "IN_PROGRESS";
    private currWinner: string|null = null;
    // every line (rows, columns, diagonal, antidiagonal) keeps how many marks it has and who owns it, a line with 2 owners is dead
    private lineCount: number[] = [];
    private lineOwner: (string|null)[] = [];
    private lineBlocked: boolean[] = [];
    private blockedLines: number = 0;

    constructor(size: number, players: string[]) {
        if(!size || size<1 || isNaN(size)) throw new Error("Invalid board size must be greater than 0.");
        if(!Number.isInteger(size)) throw new Error("Invalid board size must be a whole number.");
        if(!players || players.length<2) throw new Error("Invalid players at least 2 players are required.");
        if(new Set(players).size!==players.length) throw new Error("Invalid players each player must be unique.");
        this.size = size;
        this.players = players;
        this.createBoard();
    }

    // read only views so the game state cannot be changed from outside
    get board() {
        return this.cells.map(row=>[...row]);
    }

    get status() {
        return this.currStatus;
    }

    get winner() {
        return this.currWinner;
    }

    get turn() {
        return this.currTurn;
    }

    private get totalLines() {
        return 2 * this.size + 2;
    }

    private createScoreBoard() {
        this.lineCount = new Array(this.totalLines).fill(0);
        this.lineOwner = new Array(this.totalLines).fill(null);
        this.lineBlocked = new Array(this.totalLines).fill(false);
        this.blockedLines = 0;
    }

    private createBoard(){
        this.cells = Array.from({ length: this.size }, () => Array(this.size).fill(null));
        this.createScoreBoard();
    }

    // lines this cell belongs to: row x, column y, diagonal and antidiagonal if the cell lies on them
    private linesOf(x: number,y: number) {
        const lines = [x, this.size + y];
        if(x===y) lines.push(2 * this.size);
        if(x+y+1===this.size) lines.push(2 * this.size + 1);
        return lines;
    }

    // only place where the scores change
    private recordMove(x: number,y: number) {
        const player = this.players[this.currTurn];
        this.linesOf(x,y).forEach(line=>{
            this.lineCount[line]++;
            const owner = this.lineOwner[line];
            if(owner===null) this.lineOwner[line] = player;
            else if(owner!==player && !this.lineBlocked[line]) {
                this.lineBlocked[line] = true;
                this.blockedLines++;
            }
        })
    }

    // only reads the scores, a full line that is not blocked belongs to one player
    private hasWon(x: number,y: number) {
        return this.linesOf(x,y).some(line=>this.lineCount[line]===this.size && !this.lineBlocked[line]);
    }

    // every line has both players so nobody can win anymore
    private isDraw() {
        return this.blockedLines===this.totalLines;
    }

    private checkBoard() {
        if(this.currStatus==="WIN") {
            throw new Error(`The game has already ended reset to play again.`);
        }
        if(this.currStatus==="DRAW") {
            throw new Error(`The game is already exhausted, nobody can win. Reset to play again.`);
        }
    }

    move(x:number,y:number): MoveResult {
        this.checkBoard();
        if(!Number.isInteger(x)||!Number.isInteger(y)||x<1||y<1||x>this.size||y>this.size) throw new Error(`Invalid input, move must be in range of 1 - ${this.size}.`);
        const currVal = this.cells[x-1][y-1];
        if(currVal) throw new Error(`Invalid move(${x},${y}) place already filled with ${currVal}.`);
        const player = this.players[this.currTurn];
        this.cells[x-1][y-1] = player;
        this.recordMove(x-1,y-1);
        if(this.hasWon(x-1,y-1)) {
            this.currStatus = "WIN";
            this.currWinner = player;
        } else if(this.isDraw()) {
            this.currStatus = "DRAW";
        } else {
            this.currTurn = (this.currTurn+1) % this.players.length;
        }
        return { status: this.currStatus, player, winner: this.currWinner };
    }

    reset(playerStart = 0){
        if(!Number.isInteger(playerStart)||playerStart<0||playerStart>=this.players.length) throw new Error(`Invalid start player must be a whole number from 0 - ${this.players.length-1}.`);
        this.currTurn = playerStart;
        this.currStatus = "IN_PROGRESS";
        this.currWinner = null;
        this.createBoard();
    }
}


try {
    const game1 = new TicTacToe(3,["X","Y"]);
    const moves = [[1,1],[1,2],[1,3],[3,1],[2,2],[3,3],[3,2],[2,1]];
    moves.forEach(([x,y])=>console.log(`(${x},${y})`, game1.move(x,y))); // last move -> DRAW
    game1.move(2,3);
}catch(err){
    console.log(err);
}


// ---------------- Test cases ----------------
let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
    try {
        fn();
        passed++;
        console.log(`PASS ${name}`);
    } catch(err: any) {
        failed++;
        console.log(`FAIL ${name} -> ${err.message}`);
    }
}

function expect(actual: any, expected: any) {
    if(actual!==expected) throw new Error(`expected ${expected} but got ${actual}`);
}

function expectThrow(fn: () => void, message: string) {
    try {
        fn();
    } catch(err: any) {
        if(!err.message.includes(message)) throw new Error(`expected error "${message}" but got "${err.message}"`);
        return;
    }
    throw new Error(`expected error "${message}" but nothing was thrown`);
}

// plays the moves in order, returns the result of the last one
function play(game: TicTacToe, moves: number[][]) {
    let res: any;
    moves.forEach(([x,y]) => { res = game.move(x,y); });
    return res as MoveResult;
}

// constructor
test("constructor rejects size 0", () => expectThrow(() => new TicTacToe(0,["X","O"]), "board size"));
test("constructor rejects negative size", () => expectThrow(() => new TicTacToe(-3,["X","O"]), "board size"));
test("constructor rejects NaN size", () => expectThrow(() => new TicTacToe(NaN,["X","O"]), "board size"));
test("constructor rejects decimal size", () => expectThrow(() => new TicTacToe(2.5,["X","O"]), "whole number"));
test("constructor rejects empty players", () => expectThrow(() => new TicTacToe(3,[]), "at least 2"));
test("constructor rejects single player", () => expectThrow(() => new TicTacToe(3,["X"]), "at least 2"));
test("constructor rejects duplicate players", () => expectThrow(() => new TicTacToe(3,["X","X"]), "unique"));
test("constructor starts in progress with first player", () => {
    const game = new TicTacToe(3,["X","O"]);
    expect(game.status, "IN_PROGRESS");
    expect(game.winner, null);
    expect(game.turn, 0);
});

// input validation
test("move rejects 0", () => expectThrow(() => new TicTacToe(3,["X","O"]).move(0,1), "range"));
test("move rejects negative", () => expectThrow(() => new TicTacToe(3,["X","O"]).move(-1,2), "range"));
test("move rejects decimal", () => expectThrow(() => new TicTacToe(3,["X","O"]).move(1.5,2), "range"));
test("move rejects out of range", () => expectThrow(() => new TicTacToe(3,["X","O"]).move(4,1), "range"));
test("move rejects NaN", () => expectThrow(() => new TicTacToe(3,["X","O"]).move(NaN,1), "range"));
test("move rejects filled cell", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.move(1,1);
    expectThrow(() => game.move(1,1), "already filled");
});
test("invalid move does not change the turn", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.move(1,1);
    try { game.move(1,1); } catch {}
    expect(game.move(2,2).player, "O");
});

// turns
test("players alternate turns", () => {
    const game = new TicTacToe(3,["X","O"]);
    expect(game.move(1,1).player, "X");
    expect(game.move(1,2).player, "O");
    expect(game.move(1,3).player, "X");
});
test("three players rotate", () => {
    const game = new TicTacToe(4,["A","B","C"]);
    expect(game.move(1,1).player, "A");
    expect(game.move(1,2).player, "B");
    expect(game.move(1,3).player, "C");
    expect(game.move(1,4).player, "A");
});

// wins on 3x3
test("row win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[2,1],[1,2],[2,2],[1,3]]);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("column win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[1,2],[2,1],[2,2],[3,1]]);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("diagonal win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[1,2],[2,2],[1,3],[3,3]]);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("anti diagonal win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,3],[1,1],[2,2],[1,2],[3,1]]);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("second player can win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[2,1],[1,2],[2,2],[3,3],[2,3]]);
    expect(res.status, "WIN");
    expect(res.winner, "O");
});
test("win on the last cell of the board is a win not a draw", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[1,2],[2,2],[1,3],[2,3],[2,1],[3,2],[3,1],[3,3]]);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("game stays in progress before a win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[2,1],[1,2]]);
    expect(res.status, "IN_PROGRESS");
    expect(res.winner, null);
});
test("mixed marks in a row do not win", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[1,2],[1,3]]);
    expect(res.status, "IN_PROGRESS");
});

// wins on bigger boards
test("1x1 board first move wins", () => {
    const res = new TicTacToe(1,["X","O"]).move(1,1);
    expect(res.status, "WIN");
    expect(res.winner, "X");
});
test("2x2 row win", () => {
    const res = play(new TicTacToe(2,["X","O"]), [[1,1],[2,1],[1,2]]);
    expect(res.status, "WIN");
});
for(const n of [4,5,6,7]) {
    // X walks the anti diagonal, O drops marks one column to the side so it never lines up
    test(`${n}x${n} anti diagonal win`, () => {
        const game = new TicTacToe(n,["X","O"]);
        let res: any;
        for(let i=0;i<n;i++) {
            res = game.move(i+1,n-i);
            if(i<n-1) game.move(i+1,(n-i)%n+1);
        }
        expect(res.status, "WIN");
        expect(res.winner, "X");
    });
    test(`${n}x${n} diagonal win`, () => {
        const game = new TicTacToe(n,["X","O"]);
        let res: any;
        for(let i=0;i<n;i++) {
            res = game.move(i+1,i+1);
            if(i<n-1) game.move(i+1,(i+1)%n+1);
        }
        expect(res.status, "WIN");
        expect(res.winner, "X");
    });
    test(`${n}x${n} row win`, () => {
        const game = new TicTacToe(n,["X","O"]);
        let res: any;
        for(let i=0;i<n;i++) {
            res = game.move(1,i+1);
            if(i<n-1) game.move(2,i+1);
        }
        expect(res.status, "WIN");
    });
    test(`${n}x${n} column win`, () => {
        const game = new TicTacToe(n,["X","O"]);
        let res: any;
        for(let i=0;i<n;i++) {
            res = game.move(i+1,1);
            if(i<n-1) game.move(i+1,2);
        }
        expect(res.status, "WIN");
    });
}

// draw
test("draw is reported by the move that causes it", () => {
    const res = play(new TicTacToe(3,["X","O"]), [[1,1],[1,2],[1,3],[3,1],[2,2],[3,3],[3,2],[2,1]]);
    expect(res.status, "DRAW");
    expect(res.winner, null);
});
test("draw happens before the board is full", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[1,2],[1,3],[3,1],[2,2],[3,3],[3,2],[2,1]]);
    expect(game.board[1][2], null);
});
test("filling the whole board without a line ends in a draw", () => {
    const game = new TicTacToe(3,["X","O"]);
    // X O X / X O O / O X X
    const moves = [[1,1],[1,2],[1,3],[2,2],[2,1],[2,3],[3,2],[3,1],[3,3]];
    let res: any;
    for(const [x,y] of moves) {
        if(game.status!=="IN_PROGRESS") break;
        res = game.move(x,y);
    }
    expect(res.status, "DRAW");
});
test("2x2 first player wins with two cells", () => {
    const res = play(new TicTacToe(2,["X","O"]), [[1,1],[1,2],[2,1]]);
    expect(res.status, "WIN");
});
test("three players on 3x3, first player wins a row", () => {
    const res = play(new TicTacToe(3,["A","B","C"]), [[1,1],[2,1],[3,1],[1,2],[2,2],[3,2],[1,3]]);
    expect(res.status, "WIN");
    expect(res.winner, "A");
});

// after the game ends
test("move after a win throws", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[2,1],[1,2],[2,2],[1,3]]);
    expectThrow(() => game.move(3,3), "already ended");
});
test("move after a draw throws", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[1,2],[1,3],[3,1],[2,2],[3,3],[3,2],[2,1]]);
    expectThrow(() => game.move(2,3), "exhausted");
});

// reset
test("reset after a win allows a new game", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[2,1],[1,2],[2,2],[1,3]]);
    game.reset();
    expect(game.status, "IN_PROGRESS");
    expect(game.winner, null);
    expect(game.move(1,1).player, "X");
});
test("reset after a draw allows a new game", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[1,2],[1,3],[3,1],[2,2],[3,3],[3,2],[2,1]]);
    game.reset();
    expect(game.status, "IN_PROGRESS");
    expect(game.move(2,3).status, "IN_PROGRESS");
});
test("reset clears the board", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.move(1,1);
    game.reset();
    expect(game.board[0][0], null);
    game.move(1,1);
});
test("reset clears old scores", () => {
    const game = new TicTacToe(3,["X","O"]);
    play(game, [[1,1],[2,1],[1,2]]);
    game.reset();
    // if the old row score survived, X would win with a single move in row 1
    expect(play(game, [[1,1],[2,1],[1,3]]).status, "IN_PROGRESS");
});
test("reset rejects a start player out of range", () => expectThrow(() => new TicTacToe(3,["X","O"]).reset(5), "start player"));
test("reset rejects a negative start player", () => expectThrow(() => new TicTacToe(3,["X","O"]).reset(-1), "start player"));
test("reset rejects a decimal start player", () => expectThrow(() => new TicTacToe(3,["X","O"]).reset(0.5), "start player"));
test("rejected reset keeps the game as it was", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.move(1,1);
    try { game.reset(5); } catch {}
    expect(game.board[0][0], "X");
    expect(game.move(2,2).player, "O");
});
test("board getter returns a copy that cannot change the game", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.board[0][0] = "Z";
    expect(game.board[0][0], null);
    game.move(1,1);
});
test("reset can pick the starting player", () => {
    const game = new TicTacToe(3,["X","O"]);
    game.reset(1);
    expect(game.move(1,1).player, "O");
});

console.log(`\n${passed} passed, ${failed} failed`);
