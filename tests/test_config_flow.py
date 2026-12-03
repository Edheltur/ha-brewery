from unittest import IsolatedAsyncioTestCase

from homeassistant.config_entries import SOURCE_USER
from homeassistant.data_entry_flow import FlowResultType

from custom_components.brewery import DOMAIN
from custom_components.brewery.config_flow import BreweryConfigFlow


class ConfigFlowTest(IsolatedAsyncioTestCase):
    async def test_user_confirmation_creates_entry(self) -> None:
        flow = BreweryConfigFlow()
        flow.handler = DOMAIN
        flow.flow_id = "brewery-test"
        flow.context = {"source": SOURCE_USER}

        form = await flow.async_step_user()
        self.assertEqual(form["type"], FlowResultType.FORM)
        self.assertEqual(form["step_id"], "user")

        result = await flow.async_step_user({})
        self.assertEqual(result["type"], FlowResultType.CREATE_ENTRY)
        self.assertEqual(result["data"], {})
        self.assertEqual(result["title"], "Brewery")
