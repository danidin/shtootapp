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
    createShtoot(userID: ID!, text: String!, space: String, mediaId: ID): Shtoot!
    createService(pathToContract: String!): Service!
    registerFcmToken(token: String!): Boolean
    unregisterFcmToken(token: String!): Boolean
  }

  type Subscription {
    shtootAdded: Shtoot!
  }
`;
