enum ExpenseType {
    SHARED = "SHARED",
    EXACT = "EXACT",
    PERCENT = "PERCENT",
    SHARES = "SHARES",
}

// all money inside the app is stored in whole paise
const toPaise = (amount: number) => Math.round(amount * 100);
const fromPaise = (paise: number) => paise / 100;

interface SplitStrategy {
    validate(amount: number, count: number, params: number[]): void;
    split(amount: number, count: number, params: number[]): number[];
}

// divides amount by weights, leftover paise go one by one to the first users so nothing goes missing
function splitByWeights(amount: number, weights: number[]): number[] {
    const totalWeight = weights.reduce((prev, curr) => prev + curr, 0);
    const parts = weights.map(w => Math.floor(amount * w / totalWeight));
    let left = amount - parts.reduce((prev, curr) => prev + curr, 0);
    for (let i = 0; left > 0; i = (i + 1) % parts.length, left--) parts[i]++;
    return parts;
}

class SharedSplit implements SplitStrategy {
    validate() {}
    split(amount: number, count: number) {
        return splitByWeights(amount, new Array(count).fill(1));
    }
}

class ExactSplit implements SplitStrategy {
    validate(amount: number, count: number, params: number[]) {
        if(params.length !== count) throw Error("Division params mismatch!")
        const total = params.reduce((prev, curr) => prev + toPaise(curr), 0);
        if(total !== amount) throw Error("Split does not add up!")
    }
    split(amount: number, count: number, params: number[]) {
        return params.map(toPaise);
    }
}

class PercentSplit implements SplitStrategy {
    validate(amount: number, count: number, params: number[]) {
        if(params.length !== count) throw Error("Division params mismatch!")
        const total = params.reduce((prev, curr) => prev + curr, 0);
        if(Math.abs(total - 100) > 0.001) throw Error("Split does not add up!")
    }
    split(amount: number, count: number, params: number[]) {
        return splitByWeights(amount, params);
    }
}

class SharesSplit implements SplitStrategy {
    validate(amount: number, count: number, params: number[]) {
        if(params.length !== count) throw Error("Division params mismatch!")
        if(params.some(p => p <= 0)) throw Error("Shares must be positive!")
    }
    split(amount: number, count: number, params: number[]) {
        return splitByWeights(amount, params);
    }
}

const splitStrategies: Record<ExpenseType, SplitStrategy> = {
    [ExpenseType.SHARED]: new SharedSplit(),
    [ExpenseType.EXACT]: new ExactSplit(),
    [ExpenseType.PERCENT]: new PercentSplit(),
    [ExpenseType.SHARES]: new SharesSplit(),
};

class Transactions {
    id: string;
    expense: Expense;
    amount: number;
    from: User;
    to: User;
    isPaid: boolean;

    constructor(id: string, expense: Expense, amount: number, from: User, to: User, isPaid: boolean) {
        this.id = id;
        this.expense = expense;
        this.amount = amount;
        this.from = from;
        this.to = to;
        this.isPaid = isPaid;
    }
}

class Expense {
    id: string;
    amount: number;
    isPaid: boolean = false;
    paidBy: User;
    paidTo: User[];
    expenseType: ExpenseType;
    transactions: Transactions[] = [];

    constructor(id: string, amount: number, paidBy: User, paidTo: User[], expenseType: ExpenseType, divisionParams: number[]) {
        this.id = id;
        this.amount = amount;
        this.paidBy = paidBy;
        this.paidTo = paidTo;
        this.expenseType = expenseType;
        const amtForEachUser = splitStrategies[expenseType].split(amount, paidTo.length, divisionParams);
        this.paidTo.forEach((user, i) => {
            if(user.id!==paidBy.id) {
                this.transactions.push(new Transactions(`${this.transactions.length + 1}`, this, amtForEachUser[i], paidBy, user, false));
            }
        });
        this.checkExpensePaid();
    }

    markTransactionPaid(userId: string) {
        const idx = this.transactions.findIndex(ele=>ele.to.id === userId && !ele.isPaid);
        if(idx === -1) throw Error("Transaction not found!")
        this.transactions[idx].isPaid = true;
    }

    checkExpensePaid() {
        this.isPaid = this.transactions.every(t=>t.isPaid);
    }
}



class User {
    id: string;
    name: string;

    constructor(id: string, name: string) {
        this.id = id;
        this.name = name;
    }
}



class SplitWise {
    id: string;
    expenses: Expense[] = [];
    users: User[] = [];
    billMap: Map<string, Map<string, number>> = new Map();

    constructor(id: string) {
        this.id = id;
    }

    addExpense(expense: Expense) {
        this.expenses.push(expense);
    }

    addUser(id: string, name: string) {
        const findViaId = this.users.find(ele=>ele.id===id);
        if(findViaId) throw Error("Already id taken!")
        const user = new User(id, name);
        this.users.push(user);
        this.billMap.set(user.id, new Map());
        // Add all other users to the bill map with 0 balance
        for (const otherUser of this.users) {
            if (otherUser !== user) {
                this.billMap.get(user.id)?.set(otherUser.id, 0);
            }
        }
    }


    addBill(paidBy: User, splitAmong: User[], amount: number, expenseType: ExpenseType = ExpenseType.EXACT, divisionParams: number[] = []) {
        const paise = toPaise(amount);
        if(paise <= 0) throw Error("Amount must be positive!")
        if(!this.users.find(u=>u.id===paidBy.id)) throw Error("Payer not found!")
        if(splitAmong.length === 0) throw Error("Nobody to split with!")
        const ids = splitAmong.map(u=>u.id);
        if(new Set(ids).size !== ids.length) throw Error("Duplicate users in split!")
        if(ids.some(id=>!this.users.find(u=>u.id===id))) throw Error("User not found!")
        splitStrategies[expenseType].validate(paise, splitAmong.length, divisionParams);

        const expense = new Expense(`${this.expenses.length + 1}`, paise, paidBy, splitAmong, expenseType, divisionParams);
        this.addExpense(expense);
        expense.transactions.forEach(ele => {
            const creditor = ele.from.id; // paid the bill
            const debtor = ele.to.id;     // owes the creditor
            this.updateBalance(debtor, creditor, ele.amount);
        });
    }

    // billMap[debtor][creditor] > 0 means debtor owes creditor, a pair is stored only once
    updateBalance(debtor: string, creditor: string, amount: number) {
        const debtorRow = this.billMap.get(debtor);
        const creditorRow = this.billMap.get(creditor);

        if (debtorRow?.has(creditor)) {
            debtorRow.set(creditor, debtorRow.get(creditor)! + amount);
        } else if (creditorRow?.has(debtor)) {
            creditorRow.set(debtor, creditorRow.get(debtor)! - amount);
        } else {
            if (!debtorRow) this.billMap.set(debtor, new Map());
            this.billMap.get(debtor)!.set(creditor, amount);
        }
    }

    settleUp(expenseId: string, userId: string) {
        const expense = this.expenses.find(e=>e.id===expenseId);
        if(!expense) throw Error("Expense not found!")
        const transaction = expense.transactions.find(t=>t.to.id===userId && !t.isPaid);
        if(!transaction) throw Error("Transaction not found!")
        expense.markTransactionPaid(userId);
        expense.checkExpensePaid();
        this.updateBalance(transaction.to.id, transaction.from.id, -transaction.amount);
    }

    getBalances() {
        const everyExpense: string[] = [];

        this.billMap.forEach((row, puid) => {
            row.forEach((amt, uid) => {
                if (amt === 0) return;
                if (amt > 0) {
                    everyExpense.push(`${puid} owes ${uid} $${fromPaise(amt)}`);
                } else {
                    everyExpense.push(`${uid} owes ${puid} $${fromPaise(-amt)}`);
                }
            });
        });
        return everyExpense;
    }

    simplify() {
        const net = new Map<string, number>();
        this.billMap.forEach((row, puid) => {
            row.forEach((amt, uid) => {
                net.set(puid, (net.get(puid) ?? 0) - amt);
                net.set(uid, (net.get(uid) ?? 0) + amt);
            });
        });

        const creditors: [string, number][] = [];
        const debtors: [string, number][] = [];
        net.forEach((bal, id) => {
            if (bal > 0) creditors.push([id, bal]);
            if (bal < 0) debtors.push([id, -bal]);
        });

        const everyPayment: string[] = [];
        while (creditors.length && debtors.length) {
            creditors.sort((a, b) => b[1] - a[1]);
            debtors.sort((a, b) => b[1] - a[1]);
            const pay = Math.min(creditors[0][1], debtors[0][1]);
            everyPayment.push(`${debtors[0][0]} owes ${creditors[0][0]} $${fromPaise(pay)}`);
            creditors[0][1] -= pay;
            debtors[0][1] -= pay;
            if (creditors[0][1] === 0) creditors.shift();
            if (debtors[0][1] === 0) debtors.shift();
        }
        return everyPayment;
    }
}


function check(label: string, actual: string[], expected: string[]): void {
    const a = [...actual].sort().join("\n");
    const e = [...expected].sort().join("\n");
    if (a === e) console.log(`PASS  ${label}`);
    else console.log(`FAIL  ${label}\n  expected:\n${e || "(empty)"}\n  got:\n${a || "(empty)"}`);
  }
  
  function checkValue(label: string, actual: unknown, expected: unknown): void {
    if (actual === expected) console.log(`PASS  ${label}`);
    else console.log(`FAIL  ${label}: expected ${expected}, got ${actual}`);
  }
  
  function expectError(label: string, fn: () => void): void {
    try {
      fn();
      console.log(`FAIL  ${label}: no error thrown`);
    } catch {
      console.log(`PASS  ${label}`);
    }
  }
  
  const app = new SplitWise("test");
  app.addUser("u1", "Asha");
  app.addUser("u2", "Bilal");
  app.addUser("u3", "Chen");
  app.addUser("u4", "Divya");
  const user = (id: string): User => app.users.find((u) => u.id === id)!;
  const u1 = user("u1"), u2 = user("u2"), u3 = user("u3"), u4 = user("u4");
  
  // ---------- 0. Users ----------
  check("0: no balances yet", app.getBalances(), []);
  expectError("0: duplicate user id throws", () => app.addUser("u1", "Someone"));
  
  // ---------- 1. SHARED ----------
  // u1 pays 1000 for all 4 → each share is 250; u1 already paid his own.
  app.addBill(u1, [u1, u2, u3, u4], 1000, ExpenseType.SHARED);
  checkValue("1: one bill creates one expense", app.expenses.length, 1);
  checkValue("1: 3 transactions (none for the payer)", app.expenses[0].transactions.length, 3);
  check("1: shared split", app.getBalances(), [
    "u2 owes u1 $250",
    "u3 owes u1 $250",
    "u4 owes u1 $250",
  ]);
  
  // ---------- 2. EXACT ----------
  // u1 pays 1250; only u2 (370) and u3 (880) share it. u2: 250 + 370 = 620, u3: 250 + 880 = 1130.
  app.addBill(u1, [u2, u3], 1250, ExpenseType.EXACT, [370, 880]);
  check("2: exact split", app.getBalances(), [
    "u2 owes u1 $620",
    "u3 owes u1 $1130",
    "u4 owes u1 $250",
  ]);
  
  // ---------- 3. PERCENT + netting ----------
  // u4 pays 1200: u1 40% = 480, others 20% = 240.
  // u4 owed u1 250, u1 now owes u4 480 → one net line: u1 owes u4 230.
  app.addBill(u4, [u1, u2, u3, u4], 1200, ExpenseType.PERCENT, [40, 20, 20, 20]);
  const afterThree = [
    "u1 owes u4 $230",
    "u2 owes u1 $620",
    "u2 owes u4 $240",
    "u3 owes u1 $1130",
    "u3 owes u4 $240",
  ];
  check("3: percent split + netting", app.getBalances(), afterThree);

  // ---------- 4. Bad bills ----------
  const expensesBefore = app.expenses.length;
  const ghost = new User("u9", "Ghost");
  expectError("4: unknown user in split", () => app.addBill(u1, [u1, ghost], 100, ExpenseType.SHARED));
  expectError("4: unknown payer", () => app.addBill(ghost, [u1, u2], 100, ExpenseType.SHARED));
  expectError("4: zero amount", () => app.addBill(u1, [u1, u2], 0, ExpenseType.SHARED));
  expectError("4: negative amount", () => app.addBill(u1, [u1, u2], -50, ExpenseType.SHARED));
  expectError("4: empty split", () => app.addBill(u1, [], 100, ExpenseType.SHARED));
  expectError("4: duplicate user in split", () => app.addBill(u1, [u2, u2], 100, ExpenseType.SHARED));
  expectError("4: exact does not add up", () => app.addBill(u1, [u2, u3], 100, ExpenseType.EXACT, [30, 30]));
  expectError("4: percent is not 100", () => app.addBill(u1, [u2, u3], 100, ExpenseType.PERCENT, [50, 40]));
  expectError("4: params length mismatch", () => app.addBill(u1, [u2, u3], 100, ExpenseType.EXACT, [100]));
  checkValue("4: bad bills are not saved", app.expenses.length, expensesBefore);
  check("4: balances unchanged", app.getBalances(), afterThree);

  // ---------- 5. Settle up ----------
  // u2 and u3 pay back their 250 share of bill 1 → 620 / 1130 become 370 / 880.
  app.settleUp("1", "u2");
  app.settleUp("1", "u3");
  check("5: balances after settling", app.getBalances(), [
    "u1 owes u4 $230",
    "u2 owes u1 $370",
    "u2 owes u4 $240",
    "u3 owes u1 $880",
    "u3 owes u4 $240",
  ]);
  checkValue("5: transaction stays a Transactions", app.expenses[0].transactions[0] instanceof Transactions, true);
  checkValue("5: transaction marked paid", app.expenses[0].transactions[0].isPaid, true);
  checkValue("5: bill not fully paid yet", app.expenses[0].isPaid, false);
  expectError("5: settle same transaction twice", () => app.settleUp("1", "u2"));
  expectError("5: settle unknown expense", () => app.settleUp("99", "u2"));
  expectError("5: settle user not in expense", () => app.settleUp("2", "u4"));
  app.settleUp("1", "u4");
  checkValue("5: bill fully paid", app.expenses[0].isPaid, true);

  // ---------- 6. Rounding ----------
  const app2 = new SplitWise("rounding");
  app2.addUser("a", "A");
  app2.addUser("b", "B");
  app2.addUser("c", "C");
  const a = app2.users[0], b = app2.users[1], c = app2.users[2];
  app2.addBill(a, [a, b, c], 100, ExpenseType.SHARED);
  check("6: 100 split 3 ways", app2.getBalances(), ["b owes a $33.33", "c owes a $33.33"]);

  // ---------- 7. Simplify ----------
  // u4 settled bill 1, so u1 owes u4 480. net: u4 +960, u1 +770 are owed; u2 -610, u3 -1120 owe
  check("7: simplify", app.simplify(), [
    "u3 owes u4 $960",
    "u2 owes u1 $610",
    "u3 owes u1 $160",
  ]);

  // ---------- 8. No paisa goes missing + SHARES ----------
  const app3 = new SplitWise("paise");
  ["p", "q", "r", "s"].forEach(id => app3.addUser(id, id.toUpperCase()));
  const p = app3.users[0], q = app3.users[1], r = app3.users[2], s = app3.users[3];
  app3.addBill(p, [q, r, s], 100, ExpenseType.SHARED);
  checkValue("8: 100 over 3 users adds up to exactly 100", app3.expenses[0].transactions.reduce((sum, t) => sum + t.amount, 0), 10000);
  check("8: leftover paisa goes to first user", app3.getBalances(), ["q owes p $33.34", "r owes p $33.33", "s owes p $33.33"]);
  // q pays 400, shares 2:1:1 → p 200, q 100, r 100
  app3.addBill(q, [p, q, r], 400, ExpenseType.SHARES, [2, 1, 1]);
  check("8: shares 2:1:1", app3.getBalances(), [
    "p owes q $166.66",
    "r owes p $33.33",
    "r owes q $100",
    "s owes p $33.33",
  ]);
  expectError("8: shares must be positive", () => app3.addBill(p, [q, r], 100, ExpenseType.SHARES, [0, 1]));
  expectError("8: shares length mismatch", () => app3.addBill(p, [q, r], 100, ExpenseType.SHARES, [1]));
