# Pairing

A phone pairs with the owner's computer by typing a short code that the owner asked for on
the computer. The code is shown only there, works once, expires quickly, and is withdrawn after
a few wrong guesses. A paired phone holds a key the owner can revoke at any time.

## Story: Pair a phone with a code from the computer

> As the owner, I want to pair my phone by typing a code my computer shows me, so that no one else's device can join.

### The owner offers a code while there is room for another device

The model keeps the limits small so simulation reaches them; the app passes its own. Offering a
new code replaces the one before it.

```quint
type Device = { id: int }
type Pairing = { offered: bool, age: int, misses: int, uses: int, devices: List[Device], nextId: int }

pure val CODE_TTL: int = 2
pure val MAX_MISSES: int = 3
pure val MAX_DEVICES: int = 2
pure val initial: Pairing = { offered: false, age: 0, misses: 0, uses: 0, devices: [], nextId: 1 }

pure def canOffer(s: Pairing): bool = s.devices.length() < MAX_DEVICES
pure def offer(s: Pairing): Pairing = { ...s, offered: true, age: 0, misses: 0, uses: 0 }
```

### A device pairs with the live code, once

```quint
pure def canClaim(s: Pairing): bool = s.offered and s.age < CODE_TTL and s.devices.length() < MAX_DEVICES
pure def claim(s: Pairing): Pairing = { ...s, offered: false, uses: s.uses + 1, devices: s.devices.append({ id: s.nextId }), nextId: s.nextId + 1 }
```

### A wrong code counts against the offer, and too many withdraw it

```quint
pure def canMiss(s: Pairing): bool = s.offered
pure def miss(s: Pairing): Pairing = { ...s, misses: s.misses + 1, offered: s.misses + 1 < MAX_MISSES }
```

### A code expires when its time is up

```quint
pure def canTick(s: Pairing): bool = s.offered
pure def tick(s: Pairing): Pairing = { ...s, age: s.age + 1, offered: s.age + 1 < CODE_TTL }
```

### A code works at most once

```quint
pure def alwaysSingleUse(s: Pairing): bool = s.uses <= 1
```

### An offered code is never past its lifetime

```quint
pure def alwaysLive(s: Pairing): bool = not(s.offered) or s.age < CODE_TTL
```

### An offered code has not used up its guesses

```quint
pure def alwaysMissesBounded(s: Pairing): bool = not(s.offered) or s.misses < MAX_MISSES
```

### Some run pairs a device

```quint
pure def sometimesPaired(s: Pairing): bool = s.devices.length() > 0
```

### Some run withdraws a code after wrong guesses

```quint
pure def sometimesWithdrawn(s: Pairing): bool = not(s.offered) and s.misses == MAX_MISSES
```

## Story: Stay in control of paired devices

> As the owner, I want to see and revoke paired devices, so that a lost phone stops working at once.

### The owner revokes a paired device

```quint
pure def canRevoke(s: Pairing, id: int): bool = s.devices.indices().exists(i => s.devices[i].id == id)
pure def revoke(s: Pairing, id: int): Pairing = { ...s, devices: s.devices.select(d => d.id != id) }
```

### Never more devices than the limit

```quint
pure def alwaysBounded(s: Pairing): bool = s.devices.length() <= MAX_DEVICES
```

### Every device id was issued once

```quint
pure def alwaysIdsIssued(s: Pairing): bool = s.devices.indices().forall(i => s.devices[i].id < s.nextId and s.devices.indices().forall(j => i == j or s.devices[i].id != s.devices[j].id))
```

### Some run fills every device slot

```quint
pure def sometimesFull(s: Pairing): bool = s.devices.length() == MAX_DEVICES
```
