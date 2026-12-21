"""Real pointer interactions for the shared product listbox picker."""
import json
from playwright.sync_api import expect


def choose_product_option(page, trigger, value=None, label=None):
    # Popup listbox carries the same accessible label during its exit presence.
    trigger = trigger.and_(page.get_by_role('button'))
    trigger.click()
    options = page.get_by_role('listbox').locator('[role="option"]')
    option = (options.filter(has_text=label) if label is not None else
              page.get_by_role('listbox').locator('[role="option"][data-value=' + json.dumps(value) + ']'))
    expect(option).to_have_count(1)
    option.click()
    expect(trigger).to_have_attribute('aria-expanded', 'false')
    expect(page.get_by_role('listbox')).to_have_count(0)


def verify_product_picker_keyboard(page, trigger):
    trigger = trigger.and_(page.get_by_role('button'))
    trigger.focus()
    trigger.press('ArrowDown')
    options = page.get_by_role('listbox').locator('[role="option"]:not([disabled])')
    expect(options.first).to_be_visible()
    expect(page.get_by_role('listbox').locator('[role="option"][aria-selected="true"]')).to_be_focused()
    page.keyboard.press('Home')
    expect(options.first).to_be_focused()
    page.keyboard.press('End')
    expect(options.last).to_be_focused()
    first_label = options.first.inner_text().strip()
    page.keyboard.press(first_label[0].lower())
    expect(options.first).to_be_focused()
    page.keyboard.press('Escape')
    expect(trigger).to_have_attribute('aria-expanded', 'false')
    expect(page.get_by_role('listbox')).to_have_count(0)
    expect(trigger).to_be_focused()
