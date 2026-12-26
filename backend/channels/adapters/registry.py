from identity.errors import IdentityError
from .lazada import LazadaAdapter
from .shopee import ShopeeAdapter
from .tiktok import TikTokAdapter

ADAPTERS = {
    'tiktok': TikTokAdapter(),
    'shopee': ShopeeAdapter(),
    'lazada': LazadaAdapter(),
}


def get_adapter(platform):
    adapter = ADAPTERS.get(str(platform or '').lower())
    if adapter is None:
        raise IdentityError('UNSUPPORTED_PLATFORM', f'Unsupported channel platform: {platform!r}.')
    return adapter
