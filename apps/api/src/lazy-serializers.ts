import { SerializerSelector } from '@fastify/fast-json-stringify-compiler';

type SerializerFactory = ReturnType<typeof SerializerSelector>;

export function lazySerializers(build: SerializerFactory = SerializerSelector()): SerializerFactory {
  return (externalSchemas, options) => {
    const compile = build(externalSchemas, options);
    return route => {
      let serialize: ((doc: unknown) => string) | undefined;
      return doc => (serialize ??= compile(route))(doc);
    };
  };
}
