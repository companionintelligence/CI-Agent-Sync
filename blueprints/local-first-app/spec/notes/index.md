# Notes

A private notebook. Every note stays on the owner's machine: the app listens on loopback
only, stores notes in a local file, and sends nothing anywhere.

## Story: Keep notes on this machine

> As the owner, I want to add and archive notes in a notebook that never leaves my machine.

### A note can be added while the notebook has room

The model keeps the limit small so simulation reaches it; the app passes its own limit.

```quint
type Note = { id: int, archived: bool }
type State = { notes: List[Note], nextId: int }

pure val MAX_NOTES: int = 3
pure val initial: State = { notes: [], nextId: 1 }

pure def canAdd(s: State): bool = s.notes.length() < MAX_NOTES
pure def add(s: State): State = { notes: s.notes.append({ id: s.nextId, archived: false }), nextId: s.nextId + 1 }
```

### The notebook never holds more than its limit

```quint
pure def alwaysBounded(s: State): bool = s.notes.length() <= MAX_NOTES
```

### Every note has an id below the next id

```quint
pure def alwaysIdsIssued(s: State): bool = s.notes.indices().forall(i => s.notes[i].id < s.nextId)
```

## Story: Archive what is done

> As the owner, I want to archive a note so it leaves my list but is never lost.

### Only a live note can be archived

```quint
pure def canArchive(s: State, id: int): bool = s.notes.indices().exists(i => s.notes[i].id == id and not(s.notes[i].archived))
pure def archive(s: State, id: int): State = { ...s, notes: s.notes.foldl([], (acc, n) => acc.append(if (n.id == id) { ...n, archived: true } else n)) }
```

### Some run fills the notebook

```quint
pure def sometimesFull(s: State): bool = s.notes.length() == MAX_NOTES
```

### Some run archives a note

```quint
pure def sometimesArchived(s: State): bool = s.notes.indices().exists(i => s.notes[i].archived)
```
