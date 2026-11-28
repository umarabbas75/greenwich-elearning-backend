"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuizController = void 0;
const common_1 = require("@nestjs/common");
const quiz_service_1 = require("./quiz.service");
const dto_1 = require("../dto");
const passport_1 = require("@nestjs/passport");
const decorator_1 = require("../decorator");
let QuizController = class QuizController {
    constructor(appService) {
        this.appService = appService;
    }
    getQuiz(params, user) {
        return this.appService.getQuiz(params.id, user.role);
    }
    getAllQuizzes(user, search, page, pageSize, courseId, assigned, includeArchived, chapterId, excludeChapterId, hasFeedback) {
        return this.appService.getAllQuizzes(user.role, {
            search,
            page: page ? Number(page) : undefined,
            limit: pageSize ? Number(pageSize) : undefined,
            courseId,
            chapterId,
            excludeChapterId,
            assigned: assigned === 'true' ? true : assigned === 'false' ? false : undefined,
            hasFeedback: hasFeedback === 'true'
                ? true
                : hasFeedback === 'false'
                    ? false
                    : undefined,
            includeArchived: includeArchived === 'true',
        });
    }
    getReviewLessons(courseId, user) {
        return this.appService.getReviewLessons(courseId, user.role);
    }
    getAllAssignQuizzes(params, user) {
        return this.appService.getAllAssignQuizzes(params.id, user.role, user.id, user.email);
    }
    reorderChapterQuizzes(body) {
        return this.appService.reorderChapterQuizzes(body);
    }
    getChapterQuizzesReport(params, user) {
        return this.appService.getChapterQuizzesReport(params.chapterId, user.id);
    }
    getAllQuizReport() {
        return this.appService.getAllQuizReport();
    }
    createChapterQuizzesReport(body, user) {
        return this.appService.createChapterQuizzesReport(user.id, body.chapterId, user.email);
    }
    retakeChapterQuiz(body, user) {
        return this.appService.retakeChapterQuiz(user.id, body.chapterId, user.email);
    }
    createQuiz(body) {
        return this.appService.createQuiz(body);
    }
    updateQuiz(body, params) {
        return this.appService.updateQuiz(params.id, body);
    }
    deleteQuiz(user, params) {
        return this.appService.deleteQuiz(params.id, user.id);
    }
    restoreQuiz(user, params) {
        return this.appService.restoreQuiz(params.id, user.id);
    }
    assignQuiz(user, params) {
        return this.appService.assignQuiz(params.quizId, params.chapterId, user.id);
    }
    bulkAssignQuiz(user, body) {
        return this.appService.bulkAssignQuiz(body.chapterId, body.quizIds, user.id);
    }
    addQuizzesToChapter(user, body) {
        return this.appService.bulkAssignQuiz(body.chapterId, body.quizIds, user.id);
    }
    unAssignQuiz(user, body) {
        return this.appService.unAssignQuiz(body.quizId, body.chapterId, user.id);
    }
    checkQuiz(body, user) {
        return this.appService.checkQuiz(user.id, body, user.email);
    }
    getUserQuizAnswers(params, user) {
        return this.appService.getUserQuizAnswers(user.id, params.id);
    }
};
exports.QuizController = QuizController;
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/:id'),
    __param(0, (0, common_1.Param)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.ParamsDto, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Query)('search')),
    __param(2, (0, common_1.Query)('page')),
    __param(3, (0, common_1.Query)('pageSize')),
    __param(4, (0, common_1.Query)('courseId')),
    __param(5, (0, common_1.Query)('assigned')),
    __param(6, (0, common_1.Query)('includeArchived')),
    __param(7, (0, common_1.Query)('chapterId')),
    __param(8, (0, common_1.Query)('excludeChapterId')),
    __param(9, (0, common_1.Query)('hasFeedback')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, String, String, String, String, String, String, String, String]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getAllQuizzes", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/review-lessons/:courseId'),
    __param(0, (0, common_1.Param)('courseId')),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [String, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getReviewLessons", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/getAllAssignQuizzes/:id'),
    __param(0, (0, common_1.Param)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.ParamsDto, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getAllAssignQuizzes", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Patch)('/chapter/reorder'),
    __param(0, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.UpdateChapterQuizOrderDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "reorderChapterQuizzes", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/getChapterQuizzesReport/:chapterId'),
    __param(0, (0, common_1.Param)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getChapterQuizzesReport", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Get)('/getAllQuizReport'),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", []),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getAllQuizReport", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwtHeartbeat')),
    (0, common_1.Post)('/createChapterQuizzesReport'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "createChapterQuizzesReport", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('cJwt')),
    (0, common_1.Post)('/retakeChapterQuiz'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "retakeChapterQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Post)('/'),
    __param(0, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.QuizDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "createQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Put)('/:id'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, common_1.Param)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.UpdateQuizDto,
        dto_1.ParamsDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "updateQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Delete)('/:id'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Param)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, dto_1.ParamsDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "deleteQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Post)('/:id/restore'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Param)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, dto_1.ParamsDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "restoreQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Put)('/assignQuiz/:quizId/:chapterId'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Param)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, dto_1.AssignQuizDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "assignQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Put)('/assignQuiz/bulk'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, dto_1.BulkAssignQuizDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "bulkAssignQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Put)('/placements/bulk'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, dto_1.BulkAssignQuizDto]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "addQuizzesToChapter", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('jwt')),
    (0, common_1.Put)('/user/unAssignQuiz'),
    __param(0, (0, decorator_1.GetUser)()),
    __param(1, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "unAssignQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('uJwt')),
    (0, common_1.Post)('/checkQuiz/'),
    __param(0, (0, common_1.Body)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.CheckQuiz, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "checkQuiz", null);
__decorate([
    (0, common_1.UseGuards)((0, passport_1.AuthGuard)('uJwt')),
    (0, common_1.Get)('/user/getQuizAnswers/:id'),
    __param(0, (0, common_1.Param)()),
    __param(1, (0, decorator_1.GetUser)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [dto_1.ParamsDto, Object]),
    __metadata("design:returntype", Promise)
], QuizController.prototype, "getUserQuizAnswers", null);
exports.QuizController = QuizController = __decorate([
    (0, common_1.Controller)('quizzes'),
    __metadata("design:paramtypes", [quiz_service_1.QuizService])
], QuizController);
//# sourceMappingURL=quiz.controller.js.map