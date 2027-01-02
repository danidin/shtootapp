export interface User {
  ID: string;
  email: string;
  displayName: string;
}

export interface Shtoot {
  ID: string;
  userID: string;
  text: string;
  timestamp: number;
  space?: string;
  // A photo stored in ayin. ayin, not ozen, decides who may see it (see MEDIA.md).
  media?: { id: string };
  // The sender's signature, made on their device (see IDENTITY.md). Passed through unchecked:
  // clients verify it, since the server is what it protects against.
  sig?: string;
  // A reaction (one emoji; empty removes the sender's reaction) to the shtoot ref names, or the shtoot a reply
  // answers (see REACTIONS.md). Neither is encrypted or signed.
  reaction?: string;
  ref?: string;
  // A system shtoot about a missile game, with the game's ID: irun makes these, createShtoot can't (see GAME.md).
  game?: string;
}

export interface Service {
  ID: string;
  pathToContract: string;
}

