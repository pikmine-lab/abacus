import type { Trials } from './trials.ts'

export const actorTrials: Trials = {
  'actor.create': () => ({ name: 'Florist', aliases: ['Flowers'], note: 'corner of the street' }),
  'actor.edit': ({ actor }) => ({ id: actor, name: 'Baker', note: null }),
  'actor.add-alias': ({ actor }) => ({ id: actor, alias: 'Bread' }),
  'actor.merge': ({ actor, otherActor }) => ({ keepId: actor, absorbedId: otherActor }),
  actors: () => ({}),
}
