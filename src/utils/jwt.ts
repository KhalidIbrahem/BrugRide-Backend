import jwt from 'jsonwebtoken';
import { config } from '../config';

export type TokenPayload = {
  sub: string;
  tv?: number;
};

export function signToken(userId: string, tokenVersion = 1): string {
  return jwt.sign({ sub: userId, tv: tokenVersion }, config.jwt.secret, {
    algorithm: 'HS256',
    expiresIn: config.jwt.expiresIn as string,
  } as jwt.SignOptions);
}

export function verifyToken(token: string): TokenPayload {
  const decoded = jwt.verify(token, config.jwt.secret, {
    algorithms: ['HS256'],
  });
  if (!decoded || typeof decoded !== 'object' || typeof (decoded as any).sub !== 'string') {
    throw new Error('Invalid token payload');
  }
  const tv = (decoded as any).tv;
  return {
    sub: (decoded as any).sub,
    tv: typeof tv === 'number' && Number.isInteger(tv) ? tv : undefined,
  };
}
