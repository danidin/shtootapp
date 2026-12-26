import { gql } from 'apollo-server-express';

export const typeDefs = gql`
  type User {
    ID: ID!
    email: String!
    displayName: String!
  }

  type Shtoot {
    ID: ID!
    userID: ID!
    text: String!
    timestamp: Float
    space: String
    media: Media
    # The sender's signature (see IDENTITY.md). ozen passes it through; clients verify it.
    sig: String
  }

  # A photo stored in ayin (see MEDIA.md). id is the SHA-256 of the stored file.
  type Media {
    id: ID!
  }

  type Service {
    ID: ID!
    pathToContract: String!
  }

  type Query {
    users: [User!]!
    user(ID: ID!): User
    shtoots: [Shtoot!]!
    shtoot(ID: ID!): Shtoot
    services: [Service!]!
    service(ID: ID!): Service
  }

  type Mutation {
    createUser(email: String!, displayName: String!): User!
    createShtoot(userID: ID!, text: String!, space: String, mediaId: ID, sig: String): Shtoot!
    createService(pathToContract: String!): Service!
    registerFcmToken(token: String!): Boolean
    unregisterFcmToken(token: String!): Boolean
  }

  type Subscription {
    # With after, only shtoots that came after the one with that ID (see SYNC.md).
    shtootAdded(after: ID): Shtoot!
  }
`;
