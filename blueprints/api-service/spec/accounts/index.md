# Accounts

A small JSON API that keeps each account's items on the machine that runs it. It listens on
loopback unless the owner opts in, holds only a hash of each account's key, never logs who
asked or what they sent, and lets every account take its data and leave.

## Story: Keep items in an account

> As a client of this API, I want an account that holds my items, so that only my key can read or change them.

### Anyone who can reach the service can open an account while there is room

The model keeps the limits small so simulation reaches them; the service passes its own.

```quint
type Item = { id: int, owner: int }
type Store = { accounts: List[int], items: List[Item], nextAccount: int, nextItem: int, erasedItems: int }

pure val MAX_ACCOUNTS: int = 3
pure val QUOTA: int = 2
pure val initial: Store = { accounts: [], items: [], nextAccount: 1, nextItem: 1, erasedItems: 0 }

pure def canOpenAccount(s: Store): bool = s.accounts.length() < MAX_ACCOUNTS
pure def openAccount(s: Store): Store = { ...s, accounts: s.accounts.append(s.nextAccount), nextAccount: s.nextAccount + 1 }
```

### An open account adds items up to its quota

```quint
pure def isOpen(s: Store, owner: int): bool = s.accounts.indices().exists(i => s.accounts[i] == owner)
pure def holds(s: Store, owner: int): int = s.items.select(x => x.owner == owner).length()
pure def canAddItem(s: Store, owner: int): bool = isOpen(s, owner) and holds(s, owner) < QUOTA
pure def addItem(s: Store, owner: int): Store = { ...s, items: s.items.append({ id: s.nextItem, owner: owner }), nextItem: s.nextItem + 1 }
```

### No account holds more than its quota

```quint
pure def alwaysWithinQuota(s: Store): bool = s.accounts.indices().forall(i => holds(s, s.accounts[i]) <= QUOTA)
```

### Every item belongs to an open account

```quint
pure def alwaysNoOrphans(s: Store): bool = s.items.indices().forall(i => isOpen(s, s.items[i].owner))
```

### Ids are issued once and never reused

```quint
pure def alwaysIdsIssued(s: Store): bool = s.items.indices().forall(i => s.items[i].id < s.nextItem) and s.accounts.indices().forall(i => s.accounts[i] < s.nextAccount)
```

### Some account fills its quota

```quint
pure def sometimesFull(s: Store): bool = s.accounts.indices().exists(i => holds(s, s.accounts[i]) == QUOTA)
```

## Story: Take my data and leave

> As a client, I want to export everything my account holds and then erase it, so that nothing of mine stays behind.

### An export holds the account's items and nothing else

The service adds the account's id and creation time, never its key hash.

```quint
pure def exportFor(s: Store, owner: int): List[Item] = s.items.select(x => x.owner == owner)
```

### An account can erase itself and everything it holds

```quint
pure def canEraseAccount(s: Store, owner: int): bool = isOpen(s, owner)
pure def eraseAccount(s: Store, owner: int): Store = { ...s, accounts: s.accounts.select(a => a != owner), items: s.items.select(x => x.owner != owner), erasedItems: s.erasedItems + holds(s, owner) }
```

### Some run erases an account that held items

```quint
pure def sometimesErasedData(s: Store): bool = s.erasedItems > 0
```
