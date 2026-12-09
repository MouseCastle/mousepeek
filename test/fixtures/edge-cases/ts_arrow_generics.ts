import { Client as ApiClient } from './client';

export const fetchRecord = async <T>(id: string): Promise<T> => {
  const c = new ApiClient();
  return c.get<T>(id);
};

export class AuthService extends BaseService implements IRefreshable {
  async refresh(token: string): Promise<string> {
    return fetchRecord<string>(token);
  }
}
