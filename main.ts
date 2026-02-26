import { App, Plugin, PluginSettingTab, Setting, Notice, Modal, ButtonComponent } from 'obsidian';
import { exec } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

interface FlomoImporterSettings {
	outputFolder: string;
	attachFolder: string;
	dateFormat: string;
	fileNaming: string;
	importTags: boolean;
	createDailyNotes: boolean;
}

const DEFAULT_SETTINGS: FlomoImporterSettings = {
	outputFolder: 'flomo-import',
	attachFolder: 'attachments',
	dateFormat: 'YYYY-MM-DD',
	fileNaming: 'timestamp',
	importTags: true,
	createDailyNotes: false
}

interface Flomo {
	time: string;
	content: string;
	files: string[];
}

export default class FlomoImporterPlugin extends Plugin {
	settings: FlomoImporterSettings;

	async onload() {
		await this.loadSettings();

		// 添加导入命令
		this.addCommand({
			id: 'import-flomo-zip',
			name: '导入 Flomo ZIP 文件',
			callback: () => this.importFromZip()
		});

		this.addCommand({
			id: 'import-flomo-html',
			name: '导入 Flomo HTML 文件',
			callback: () => this.importFromHtml()
		});

		// 添加设置面板
		this.addSettingTab(new FlomoSettingTab(this.app, this));

		// 添加 Ribbon 图标
		this.addRibbonIcon('download', '导入 Flomo', () => {
			this.showImportModal();
		});
	}

	onunload() {}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	showImportModal() {
		new ImportModal(this.app, this).open();
	}

	getVaultPath(): string {
		// @ts-ignore - internal API
		return this.app.vault.adapter.basePath || (this.app.vault as any).root?.path || '';
	}

	async importFromZip() {
		const filePath = await this.selectFile('zip');
		if (!filePath) return;

		new Notice('开始解压 Flomo 导出文件...');

		try {
			// 创建临时目录
			const vaultPath = this.getVaultPath();
			const tempDir = path.join(vaultPath, '.flomo-temp');
			if (fs.existsSync(tempDir)) {
				fs.rmSync(tempDir, { recursive: true });
			}
			fs.mkdirSync(tempDir, { recursive: true });

			// 使用 unzip 解压
			await this.unzipFile(filePath, tempDir);

			// 查找 HTML 文件
			const htmlFile = this.findHtmlFile(tempDir);
			if (!htmlFile) {
				new Notice('未找到 HTML 文件');
				return;
			}

			// 解析并导入
			await this.parseAndImport(htmlFile, tempDir);

			// 清理临时目录
			fs.rmSync(tempDir, { recursive: true });

			new Notice('Flomo 导入完成！');
		} catch (error) {
			const err = error as Error;
			new Notice('导入失败: ' + err.message);
			console.error(error);
		}
	}

	async importFromHtml() {
		const filePath = await this.selectFile('html');
		if (!filePath) return;

		try {
			const baseDir = path.dirname(filePath);
			await this.parseAndImport(filePath, baseDir);
			new Notice('Flomo 导入完成！');
		} catch (error) {
			const err = error as Error;
			new Notice('导入失败: ' + err.message);
			console.error(error);
		}
	}

	async selectFile(extension: string): Promise<string | null> {
		return new Promise((resolve) => {
			const input = document.createElement('input');
			input.type = 'file';
			input.accept = `.${extension}`;

			input.onchange = (e) => {
				const file = (e.target as HTMLInputElement).files?.[0];
				if (file) {
					// @ts-ignore - webkitRelativePath is not in the types
					resolve((file as any).path || file.name);
				} else {
					resolve(null);
				}
			};

			input.click();
		});
	}

	async unzipFile(zipPath: string, destDir: string): Promise<void> {
		return new Promise((resolve, reject) => {
			exec(`unzip -o "${zipPath}" -d "${destDir}"`, (error) => {
				if (error) {
					reject(error);
				} else {
					resolve();
				}
			});
		});
	}

	findHtmlFile(dir: string): string | null {
		const findRecursive = (currentDir: string): string | null => {
			const entries = fs.readdirSync(currentDir, { withFileTypes: true });

			for (const entry of entries) {
				const fullPath = path.join(currentDir, entry.name);
				if (entry.isDirectory()) {
					const result = findRecursive(fullPath);
					if (result) return result;
				} else if (entry.isFile() && entry.name.endsWith('.html')) {
					return fullPath;
				}
			}
			return null;
		};

		return findRecursive(dir);
	}

	async parseAndImport(htmlPath: string, baseDir: string) {
		const htmlContent = fs.readFileSync(htmlPath, 'utf-8');
		const flomos = this.parseHtml(htmlContent, baseDir);

		new Notice(`找到 ${flomos.length} 条 Flomo 记录`);

		// 创建输出目录
		const outputFolder = this.settings.outputFolder;
		const attachFolder = path.join(outputFolder, this.settings.attachFolder);

		if (!await this.app.vault.adapter.exists(outputFolder)) {
			await this.app.vault.createFolder(outputFolder);
		}
		if (!await this.app.vault.adapter.exists(attachFolder)) {
			await this.app.vault.createFolder(attachFolder);
		}

		// 导入每条记录
		let imported = 0;
		for (const flomo of flomos) {
			await this.importFlomo(flomo, outputFolder, attachFolder, baseDir);
			imported++;
			if (imported % 50 === 0) {
				new Notice(`已导入 ${imported}/${flomos.length} 条...`);
			}
		}
	}

	parseHtml(html: string, baseDir: string): Flomo[] {
		const flomos: Flomo[] = [];

		// 匹配每个 memo div
		const memoRegex = /<div class="memo">[\s\S]*?<div class="time">(.*?)<\/div>[\s\S]*?<div class="content">([\s\S]*?)<\/div>[\s\S]*?<div class="files">([\s\S]*?)<\/div>[\s\S]*?<\/div>/g;

		let match;
		while ((match = memoRegex.exec(html)) !== null) {
			const time = match[1].trim();
			const content = this.htmlToMarkdown(match[2]);
			const files = this.parseFiles(match[3]);

			flomos.push({ time, content, files });
		}

		return flomos;
	}

	htmlToMarkdown(html: string): string {
		// 移除 <p> 标签，保留内容
		let md = html.replace(/<p>/g, '\n').replace(/<\/p>/g, '');
		// 处理列表
		md = md.replace(/<ul>/g, '\n').replace(/<\/ul>/g, '');
		md = md.replace(/<ol>/g, '\n').replace(/<\/ol>/g, '');
		md = md.replace(/<li>/g, '- ').replace(/<\/li>/g, '');
		// 处理链接
		md = md.replace(/<a href="(.*?)".*?>(.*?)<\/a>/g, '[$2]($1)');
		// 清理多余空行
		md = md.replace(/\n{3,}/g, '\n\n').trim();

		return md;
	}

	parseFiles(filesHtml: string): string[] {
		const files: string[] = [];
		const imgRegex = /src="([^"]+)"/g;

		let match;
		while ((match = imgRegex.exec(filesHtml)) !== null) {
			files.push(match[1]);
		}

		return files;
	}

	async importFlomo(flomo: Flomo, outputFolder: string, attachFolder: string, baseDir: string) {
		// 生成文件名
		const fileName = this.generateFileName(flomo);
		const filePath = `${outputFolder}/${fileName}.md`;

		// 生成 frontmatter
		const frontmatter = this.generateFrontmatter(flomo);

		// 处理附件
		let content = flomo.content;
		for (const file of flomo.files) {
			const attachPath = await this.copyAttachment(file, baseDir, attachFolder);
			if (attachPath) {
				content += `\n\n![[${attachPath}]]`;
			}
		}

		// 组合最终内容
		const finalContent = `---\n${frontmatter}\n---\n\n${content}\n`;

		// 写入文件
		await this.app.vault.adapter.write(filePath, finalContent);
	}

	generateFileName(flomo: Flomo): string {
		const time = flomo.time.replace(/[:\s]/g, '-').replace(/:/g, '-');

		// 从内容中提取前几个字作为标题
		let title = flomo.content
			.replace(/#[\w\u4e00-\u9fa5\/]+/g, '') // 移除标签
			.replace(/[\n\r]/g, ' ')
			.trim()
			.slice(0, 30)
			.replace(/[\\/:*?"<>|]/g, '');

		if (!title) {
			title = 'untitled';
		}

		if (this.settings.fileNaming === 'timestamp') {
			return `${time}_${title}`;
		} else {
			return title;
		}
	}

	generateFrontmatter(flomo: Flomo): string {
		const date = flomo.time.split(' ')[0];

		let frontmatter = `created: ${flomo.time}\ndate: ${date}`;

		// 提取标签
		if (this.settings.importTags) {
			const tags = this.extractTags(flomo.content);
			if (tags.length > 0) {
				frontmatter += `\ntags:\n${tags.map(t => `  - ${t}`).join('\n')}`;
			}
		}

		return frontmatter;
	}

	extractTags(content: string): string[] {
		const tagRegex = /#([\w\u4e00-\u9fa5\/]+)/g;
		const tags: string[] = [];
		let match;

		while ((match = tagRegex.exec(content)) !== null) {
			tags.push(match[1]);
		}

		return [...new Set(tags)];
	}

	async copyAttachment(relativePath: string, baseDir: string, attachFolder: string): Promise<string | null> {
		try {
			const sourcePath = path.join(baseDir, 'file', relativePath);
			if (!fs.existsSync(sourcePath)) {
				return null;
			}

			const fileName = path.basename(relativePath);
			const destPath = `${attachFolder}/${fileName}`;

			// 检查目标是否存在
			if (await this.app.vault.adapter.exists(destPath)) {
				return fileName;
			}

			// 复制文件
			const fileContent = fs.readFileSync(sourcePath);
			await this.app.vault.adapter.writeBinary(destPath, fileContent);

			return fileName;
		} catch (error) {
			console.error('复制附件失败:', error);
			return null;
		}
	}
}

class ImportModal extends Modal {
	plugin: FlomoImporterPlugin;

	constructor(app: App, plugin: FlomoImporterPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;

		contentEl.createEl('h2', { text: '导入 Flomo' });

		contentEl.createEl('p', {
			text: '选择导入方式：',
			attr: { style: 'margin: 20px 0;' }
		});

		new ButtonComponent(contentEl)
			.setButtonText('导入 ZIP 文件')
			.setCta()
			.onClick(() => {
				this.close();
				this.plugin.importFromZip();
			});

		contentEl.createEl('span', { text: '  ' });

		new ButtonComponent(contentEl)
			.setButtonText('导入 HTML 文件')
			.onClick(() => {
				this.close();
				this.plugin.importFromHtml();
			});
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

class FlomoSettingTab extends PluginSettingTab {
	plugin: FlomoImporterPlugin;

	constructor(app: App, plugin: FlomoImporterPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		containerEl.createEl('h2', { text: 'Flomo Importer 设置' });

		new Setting(containerEl)
			.setName('输出文件夹')
			.setDesc('导入的笔记存放的文件夹')
			.addText(text => text
				.setPlaceholder('flomo-import')
				.setValue(this.plugin.settings.outputFolder)
				.onChange(async (value) => {
					this.plugin.settings.outputFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('附件文件夹')
			.setDesc('图片等附件存放的文件夹（相对于输出文件夹）')
			.addText(text => text
				.setPlaceholder('attachments')
				.setValue(this.plugin.settings.attachFolder)
				.onChange(async (value) => {
					this.plugin.settings.attachFolder = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('文件命名方式')
			.setDesc('选择导入文件的命名方式')
			.addDropdown(dropdown => dropdown
				.addOption('timestamp', '时间戳 + 内容摘要')
				.addOption('title', '仅内容摘要')
				.setValue(this.plugin.settings.fileNaming)
				.onChange(async (value) => {
					this.plugin.settings.fileNaming = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('导入标签')
			.setDesc('将 Flomo 标签导入到 frontmatter')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.importTags)
				.onChange(async (value) => {
					this.plugin.settings.importTags = value;
					await this.plugin.saveSettings();
				}));
	}
}
