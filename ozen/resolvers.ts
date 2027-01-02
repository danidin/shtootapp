import EventEmitter from 'events';
import { GraphQLError } from 'graphql';
import { User, Shtoot, Service } from './entities.js';
import { sendShtootSaidEvent } from './partzoof-producer.js';

export const eventBus = new EventEmitter();
export const SHTOOT_ADDED = 'SHTOOT_ADDED';

export const users: User[] = [];
export const shtoots: Shtoot[] = [];
export const services: Service[] = [];

const generateID = () => Math.random().toString(36).substring(2, 12);

// A space is a comma-separated list of member emails; no space means public.
// Compare whole entries: a substring match would let "anny@x.com" into a space of "danny@x.com".
const canSee = (space: string | undefined, email: string | undefined) =>
  !space || (!!email && space.split(',').map(m => m.trim()).includes(email));

// One spelling per space, so "b,a" and "a,b,a" are the same space as "a,b".
// Applied to new shtoots and, in the consumer, to history from before this.
// peh/shtoot-add-contact.js builds new spaces the same way: keep the two in step.
export const normalizeSpace = (space: string | undefined) =>
  [...new Set((space || '').split(',').map(m => m.trim()).filter(Boolean))].sort().join(',');

export const resolvers = {
  Query: {
    users: () => users,
    user: (_: any, { ID }: { ID: string }) => users.find(u => u.ID === ID),
    shtoots: (_: any, __: any, context: { user?: { email: string } }) =>
      shtoots.filter(s => canSee(s.space, context.user?.email)),
    shtoot: (_: any, { ID }: { ID: string }, context: { user?: { email: string } }) =>
      shtoots.find(s => s.ID === ID && canSee(s.space, context.user?.email)),
    services: () => services,
    service: (_: any, { ID }: { ID: string }) => services.find(s => s.ID === ID),
  },
  Mutation: {
    createUser: (_: any, { email, displayName }: { email: string, displayName: string }) => {
      const user = { ID: generateID(), email, displayName };
      users.push(user);
      return user;
    },
    // The `userID` argument is ignored: the sender is the signed-in user.
    createShtoot: async (_: any, { text, space: rawSpace, mediaId, sig, reaction, ref }: { text: string, space?: string, mediaId?: string, sig?: string, reaction?: string, ref?: string }, context: { user?: { email: string } }) => {
      if (!context.user) throw new GraphQLError('Authentication required', { extensions: { code: 'UNAUTHENTICATED' } });
      const space = normalizeSpace(rawSpace);
      if (!canSee(space, context.user.email)) {
        throw new GraphQLError('You are not a member of this space', {
          extensions: { code: 'FORBIDDEN', http: { status: 403 } }
        });
      }
      if (mediaId != null && !/^[0-9a-f]{64}$/.test(mediaId)) {
        throw new GraphQLError('Not a media id', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      // Reactions and replies (see REACTIONS.md): the target is a shtoot in this space, and not a reaction.
      const badInput = (message: string) => new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });
      if (ref != null) {
        const target = shtoots.find(s => s.ID === ref);
        if (!target || normalizeSpace(target.space) !== space || target.reaction != null) throw badInput('Not a shtoot to react or reply to');
      }
      if (reaction != null && (ref == null || [...reaction].length > 16)) throw badInput('Not a reaction');
      // A reaction has no text and no photo; anything else has text, a photo or both.
      if (reaction != null ? text !== '' || mediaId != null : text === '' && mediaId == null) {
        throw badInput('A shtoot has text or a photo; a reaction has neither');
      }
      const shtoot: Shtoot = { ID: generateID(), userID: context.user.email, text, timestamp: 0, space: space || '' };
      // Passed through unchecked: ayin grants the space access only if the sender stored the file.
      if (mediaId) shtoot.media = { id: mediaId };
      if (sig) shtoot.sig = sig;
      if (reaction != null) shtoot.reaction = reaction;
      if (ref != null) shtoot.ref = ref;
      // meitar sends the push notifications when it consumes this event.
      await sendShtootSaidEvent(shtoot);
      return shtoot;
    },
    createService: (_: any, { pathToContract }: { pathToContract: string }) => {
      const service = { ID: generateID(), pathToContract };
      services.push(service);
      return service;
    },
  },
  Subscription: {
    shtootAdded: {
      subscribe: async function* (_: any, { after }: { after?: string | null }, context: { user?: { email: string } }) {
        const user = context.user;
        // Only what came after `after` (shtoots are kept in Partzoof order), for a
        // client that keeps the rest (see SYNC.md). An ID that isn't here replays all.
        let from = 0;
        if (after) {
          for (let i = shtoots.length - 1; i >= 0; i--) {
            if (shtoots[i].ID === after) { from = i + 1; break; }
          }
        }
        const queue: Shtoot[] = shtoots.slice(from).filter(s => canSee(s.space, user?.email));

        const handler = (shtoot: Shtoot) => {
          if (canSee(shtoot.space, user?.email)) {
            queue.push(shtoot);
          }
        };

        eventBus.on(SHTOOT_ADDED, handler);

        try {
          while (true) {
            if (queue.length > 0) {
              yield { shtootAdded: queue.shift() };
            } else {
              await new Promise(resolve => {
                const check = (shtoot: Shtoot) => {
                  if (canSee(shtoot.space, user?.email)) {
                    eventBus.off(SHTOOT_ADDED, check);
                    resolve(null);
                  }
                };
                eventBus.on(SHTOOT_ADDED, check);
              });
            }
          }
        } finally {
          eventBus.off(SHTOOT_ADDED, handler);
        }
      }
    }
  }
};
