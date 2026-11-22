import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'

export default memoryDriver

export async function companyStorage(host) {
  const storage = createStorage()
  storage.mount('dryrag', memoryDriver())
  host.onClose(() => storage.dispose())
  host.dryragOptions.storage = storage
}
