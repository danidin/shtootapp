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
}

export interface Service {
  ID: string;
  pathToContract: string;
}

